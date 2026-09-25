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


#: Транслитерация ru/kk → латиница для генерации кода курса из названия.
_TRANSLIT = {
    "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e", "ж": "zh", "з": "z", "и": "i",
    "й": "i", "к": "k", "л": "l", "м": "m", "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t",
    "у": "u", "ф": "f", "х": "h", "ц": "c", "ч": "ch", "ш": "sh", "щ": "sch", "ъ": "", "ы": "y", "ь": "",
    "э": "e", "ю": "yu", "я": "ya",
    "ә": "a", "ғ": "g", "қ": "q", "ң": "n", "ө": "o", "ұ": "u", "ү": "u", "һ": "h", "і": "i",
}


def code_from_title(title: str) -> str:
    """Код курса из названия: транслитерация, слова через дефис, верхний регистр."""
    chars: list[str] = []
    for ch in title.strip().lower():
        if ch.isascii() and ch.isalnum():
            chars.append(ch)
        else:
            chars.append(_TRANSLIT.get(ch, " "))
    code = "-".join("".join(chars).split())[:56].strip("-").upper()
    return code or "COURSE"


async def _code_taken(db: AsyncSession, organization_id: str, code: str) -> bool:
    row = (await db.execute(select(Course.id).where(Course.organization_id == organization_id, Course.code == code))).scalar_one_or_none()
    return row is not None


async def _unique_code(db: AsyncSession, organization_id: str, base: str) -> str:
    """Свободный код на основе `base`: при занятости добавляется числовой суффикс."""
    code = base
    for n in range(2, 1000):
        if not await _code_taken(db, organization_id, code):
            return code
        code = f"{base}-{n}"
    raise Conflict("Не удалось подобрать свободный код курса")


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
    values = data.model_dump()
    code = (values.pop("code") or "").strip()
    if code:
        if await _code_taken(db, user.organization_id, code):
            raise Conflict("Курс с таким кодом уже существует")
    else:
        # код не задан — генерируем из названия, чтобы для создания курса хватало одного поля
        code = await _unique_code(db, user.organization_id, code_from_title(data.title))
    course = Course(organization_id=user.organization_id, owner_id=user.id, code=code, **values)
    db.add(course)
    await db.flush()
    await write_audit(db, action="course.create", object_type="course", object_id=course.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={**values, "code": code}, ip=user.ip, user_agent=user.user_agent)
    return course


async def update_course(db: AsyncSession, user: CurrentUser, course_id: str, data: CourseUpdate) -> Course:
    course = await get_course(db, user, course_id)
    if not _can_edit(user, course):
        raise Forbidden("Редактировать курс может только владелец или администратор")
    changes = data.model_dump(exclude_unset=True)
    new_code = changes.get("code")
    if new_code and new_code != course.code and await _code_taken(db, user.organization_id, new_code):
        raise Conflict("Курс с таким кодом уже существует")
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
