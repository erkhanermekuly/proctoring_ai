"""Освобождение e-mail студента, исключённого из последней группы. Владелец — домен
«учётные записи».

Студент без групп (и без других ролей) больше никому не принадлежит: преподаватель может
снова создать студента с тем же адресом. Учётная запись без следов в системе удаляется
целиком; если студент уже входил или сдавал экзамены, записи попыток и доказательства
прокторинга сохраняются, а учётная запись архивируется: адрес заменяется служебным,
вход блокируется.
"""

from sqlalchemy import delete, exists, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    Appeal,
    AuditLog,
    ExamAssignment,
    ExamSession,
    FaceReference,
    IdentityCheck,
    MediaFile,
    ProctorMessage,
    RefreshToken,
    SessionConsent,
    User,
    UserGroup,
    UserRole,
    UserStatus,
)
from app.timeutils import utc_now

STUDENT_ROLE = "STUDENT"
ARCHIVE_DOMAIN = "deleted.proctoring.example"
# Строки, которые нельзя удалять вместе с учётной записью (попытки, биометрия, журнал).
HISTORY = (
    (ExamSession, ExamSession.student_id),
    (SessionConsent, SessionConsent.user_id),
    (IdentityCheck, IdentityCheck.user_id),
    (FaceReference, FaceReference.user_id),
    (Appeal, Appeal.student_id),
    (ProctorMessage, ProctorMessage.sender_id),
    (MediaFile, MediaFile.uploaded_by),
    (AuditLog, AuditLog.actor_id),
)


def archived_email(user_id: str) -> str:
    return f"deleted-{user_id.replace('-', '')}@{ARCHIVE_DOMAIN}"


async def has_history(db: AsyncSession, user_id: str) -> bool:
    for _model, column in HISTORY:
        if await db.scalar(select(exists().where(column == user_id))):
            return True
    return False


async def release_orphan_student(
    db: AsyncSession, organization_id: str, user_id: str
) -> str | None:
    """Удаляет или архивирует студента, не состоящего ни в одной группе. Возвращает
    ``"deleted"``/``"archived"`` или ``None``, если учётная запись не тронута (есть другие
    роли, остались группы, уже архивирована). Коммит — за вызывающим."""
    user = await db.scalar(
        select(User).where(User.organization_id == organization_id, User.id == user_id)
    )
    if user is None or {role.code for role in user.roles} != {STUDENT_ROLE}:
        return None
    if user.email.endswith("@" + ARCHIVE_DOMAIN):
        return None
    if await db.scalar(select(exists().where(UserGroup.user_id == user_id))):
        return None
    await db.execute(delete(RefreshToken).where(RefreshToken.user_id == user_id))
    if not await has_history(db, user_id):
        await db.execute(delete(ExamAssignment).where(ExamAssignment.student_id == user_id))
        await db.execute(delete(UserRole).where(UserRole.user_id == user_id))
        await db.execute(delete(User).where(User.id == user_id))
        db.expunge(user)
        return "deleted"
    await db.execute(
        update(User)
        .where(User.id == user_id)
        .values(
            email=archived_email(user_id),
            status=UserStatus.DISABLED,
            token_version=User.token_version + 1,
            updated_at=utc_now(),
        )
    )
    await db.flush()
    return "archived"
