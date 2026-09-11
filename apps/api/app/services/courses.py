"""Курсы (ТЗ §8)."""

from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.errors import Conflict, Forbidden, NotFound
from ..core.rbac import Perm
from ..models.exam import Course
from ..schemas.courses import CourseCreate, CourseUpdate


def _can_edit(user: CurrentUser, course: Course) -> bool:
    return course.owner_id == user.id or user.is_admin()


async def list_courses(db: AsyncSession, user: CurrentUser, *, search: str | None = None, include_archived: bool = False, page: int = 1, page_size: int = 50) -> tuple[list[Course], int]:
    stmt = select(Course).where(Course.organization_id == user.organization_id)
    if not include_archived:
        stmt = stmt.where(Course.is_archived.is_(False))
    if search:
        like = f"%{search}%"
        stmt = stmt.where((Course.title.ilike(like)) | (Course.code.ilike(like)))
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = (await db.execute(stmt.order_by(Course.title).offset((page - 1) * page_size).limit(page_size))).scalars().all()
    return list(rows), total


async def get_course(db: AsyncSession, user: CurrentUser, course_id: str) -> Course:
    course = (await db.execute(select(Course).where(Course.id == course_id, Course.organization_id == user.organization_id))).scalar_one_or_none()
    if course is None:
        raise NotFound("Курс не найден")
    return course


async def create_course(db: AsyncSession, user: CurrentUser, data: CourseCreate) -> Course:
    exists = (await db.execute(select(Course.id).where(Course.organization_id == user.organization_id, Course.code == data.code))).scalar_one_or_none()
    if exists:
        raise Conflict("Курс с таким кодом уже существует")
    course = Course(organization_id=user.organization_id, owner_id=user.id, **data.model_dump())
    db.add(course)
    await db.flush()
    await write_audit(db, action="course.create", object_type="course", object_id=course.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values=data.model_dump(), ip=user.ip, user_agent=user.user_agent)
    return course


async def update_course(db: AsyncSession, user: CurrentUser, course_id: str, data: CourseUpdate) -> Course:
    course = await get_course(db, user, course_id)
    if not _can_edit(user, course):
        raise Forbidden("Редактировать курс может только владелец или администратор")
    changes = data.model_dump(exclude_unset=True)
    old = {k: getattr(course, k) for k in changes}
    for k, v in changes.items():
        setattr(course, k, v)
    db.add(course)
    await write_audit(db, action="course.update", object_type="course", object_id=course.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=changes, ip=user.ip, user_agent=user.user_agent)
    return course


async def delete_course(db: AsyncSession, user: CurrentUser, course_id: str) -> None:
    course = await get_course(db, user, course_id)
    if not _can_edit(user, course):
        raise Forbidden("Удалить курс может только владелец или администратор")
    course.is_archived = True
    db.add(course)
    await write_audit(db, action="course.archive", object_type="course", object_id=course.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, ip=user.ip)


__all__ = ["list_courses", "get_course", "create_course", "update_course", "delete_course", "Perm"]
