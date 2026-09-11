"""Курсы (ТЗ §8)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.rbac import Perm
from ...schemas.common import OkResponse, Page
from ...schemas.courses import CourseCreate, CourseOut, CourseUpdate
from ...services import courses as svc
from ..deps import CurrentUser, require

router = APIRouter(prefix="/courses", tags=["courses"])


@router.get("", response_model=Page[CourseOut])
async def list_courses(search: str | None = None, include_archived: bool = False, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=500), user: CurrentUser = Depends(require(Perm.COURSES_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> Page[CourseOut]:
    rows, total = await svc.list_courses(db, user, search=search, include_archived=include_archived, page=page, page_size=page_size)
    return Page(items=[CourseOut.model_validate(r) for r in rows], total=total, page=page, page_size=page_size)


@router.post("", response_model=CourseOut, status_code=201)
async def create_course(body: CourseCreate, user: CurrentUser = Depends(require(Perm.COURSES_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> CourseOut:
    return CourseOut.model_validate(await svc.create_course(db, user, body))


@router.get("/{course_id}", response_model=CourseOut)
async def get_course(course_id: str, user: CurrentUser = Depends(require(Perm.COURSES_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> CourseOut:
    return CourseOut.model_validate(await svc.get_course(db, user, course_id))


@router.patch("/{course_id}", response_model=CourseOut)
async def update_course(course_id: str, body: CourseUpdate, user: CurrentUser = Depends(require(Perm.COURSES_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> CourseOut:
    return CourseOut.model_validate(await svc.update_course(db, user, course_id, body))


@router.delete("/{course_id}", response_model=OkResponse)
async def delete_course(course_id: str, user: CurrentUser = Depends(require(Perm.COURSES_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    await svc.delete_course(db, user, course_id)
    return OkResponse(message="Курс архивирован")
