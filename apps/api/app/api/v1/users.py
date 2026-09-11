"""Пользователи и роли (ТЗ §10). Backend — граница доверия: organization_id только из токена."""

from __future__ import annotations

from fastapi import APIRouter, Depends, File, Query, Response, UploadFile
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.errors import ValidationFailed
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...schemas.common import OkResponse, Page
from ...schemas.users import AuditEntryOut, ImportResult, ResetPasswordOut, RolesChange, UserCreate, UserDetail, UserUpdate
from ...services import reference_photo
from ...services import users as svc
from ..deps import CurrentUser, require

router = APIRouter(prefix="/users", tags=["users"])

MAX_IMPORT_BYTES = 5 * 1024 * 1024


async def _detail(db: AsyncSession, row) -> UserDetail:  # noqa: ANN001
    return UserDetail(**svc.to_detail(row, await svc.user_groups(db, row.id)))


@router.get("", response_model=Page[UserDetail])
async def list_users(role: str | None = None, group: str | None = None, search: str | None = None, is_active: bool | None = None, department_id: str | None = None, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=500), user: CurrentUser = Depends(require(Perm.USERS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> Page[UserDetail]:
    rows, total = await svc.list_users(db, user, role=role, group=group, search=search, is_active=is_active, department_id=department_id, page=page, page_size=page_size)
    return Page(items=[UserDetail(**svc.to_detail(r)) for r in rows], total=total, page=page, page_size=page_size)


@router.post("", response_model=UserDetail, status_code=201)
async def create_user(body: UserCreate, user: CurrentUser = Depends(require(Perm.USERS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> UserDetail:
    await check_rate_limit("admin", user.id)
    return await _detail(db, await svc.create_user(db, user, body))


@router.post("/import", response_model=ImportResult)
async def import_users(file: UploadFile = File(...), default_role: str = Query("student"), user: CurrentUser = Depends(require(Perm.USERS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> ImportResult:
    await check_rate_limit("admin", user.id)
    content = await file.read()
    if len(content) > MAX_IMPORT_BYTES:
        raise ValidationFailed("Файл импорта слишком большой (максимум 5 МБ)")
    return ImportResult(**await svc.import_csv(db, user, content, default_role=default_role))


@router.get("/{user_id}", response_model=UserDetail)
async def get_user(user_id: str, user: CurrentUser = Depends(require(Perm.USERS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> UserDetail:
    return await _detail(db, await svc.get_user(db, user, user_id))


@router.patch("/{user_id}", response_model=UserDetail)
async def update_user(user_id: str, body: UserUpdate, user: CurrentUser = Depends(require(Perm.USERS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> UserDetail:
    return await _detail(db, await svc.update_user(db, user, user_id, body))


@router.post("/{user_id}/roles", response_model=UserDetail)
async def change_roles(user_id: str, body: RolesChange, user: CurrentUser = Depends(require(Perm.ROLES_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> UserDetail:
    return await _detail(db, await svc.change_roles(db, user, user_id, add=body.add, remove=body.remove))


@router.post("/{user_id}/deactivate", response_model=UserDetail)
async def deactivate(user_id: str, reason: str | None = None, user: CurrentUser = Depends(require(Perm.USERS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> UserDetail:
    return await _detail(db, await svc.set_active(db, user, user_id, active=False, reason=reason))


@router.post("/{user_id}/activate", response_model=UserDetail)
async def activate(user_id: str, user: CurrentUser = Depends(require(Perm.USERS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> UserDetail:
    return await _detail(db, await svc.set_active(db, user, user_id, active=True))


@router.post("/{user_id}/reset-password", response_model=ResetPasswordOut)
async def reset_password(user_id: str, user: CurrentUser = Depends(require(Perm.USERS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> ResetPasswordOut:
    await check_rate_limit("admin", user.id)
    row, temp = await svc.reset_password(db, user, user_id)
    return ResetPasswordOut(user_id=row.id, temporary_password=temp)


@router.get("/{user_id}/audit", response_model=list[AuditEntryOut])
async def user_audit(user_id: str, limit: int = Query(200, ge=1, le=1000), user: CurrentUser = Depends(require(Perm.USERS_READ, Perm.AUDIT_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[AuditEntryOut]:
    return [AuditEntryOut.model_validate(r, from_attributes=True) for r in await svc.user_audit(db, user, user_id, limit=limit)]


__all__ = ["router", "OkResponse"]


# --- эталонное фото для face verification (ТЗ §12, §22): отдельные права, каждое действие в аудите
@router.get("/{user_id}/reference-photo", response_class=Response)
async def get_reference_photo(user_id: str, user: CurrentUser = Depends(require(Perm.BIOMETRICS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> Response:
    content, content_type = await reference_photo.read_for_staff(db, user, user_id)
    return Response(content=content, media_type=content_type, headers={"Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff"})


@router.put("/{user_id}/reference-photo", response_model=UserDetail)
async def put_reference_photo(user_id: str, file: UploadFile = File(...), user: CurrentUser = Depends(require(Perm.BIOMETRICS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> UserDetail:
    await check_rate_limit("admin", user.id)
    content = await file.read(reference_photo.MAX_BYTES + 1)
    return await _detail(db, await reference_photo.set_reference_photo(db, user, user_id, content))


@router.delete("/{user_id}/reference-photo", response_model=UserDetail)
async def delete_reference_photo(user_id: str, user: CurrentUser = Depends(require(Perm.BIOMETRICS_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> UserDetail:
    return await _detail(db, await reference_photo.delete_reference_photo(db, user, user_id))
