"""Очистка истёкших refresh-токенов (задача worker'а).

Ротация создаёт новую строку ``refresh_tokens`` при каждом обновлении access-токена, поэтому
без очистки таблица растёт с каждым экзаменационным днём. Истёкший токен отклоняется ещё при
проверке подписи JWT (``exp``), до поиска строки, — строка ему больше не нужна ни для входа, ни
для обнаружения повторного использования. Запас в сутки покрывает расхождение часов.
"""

from datetime import timedelta

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import RefreshToken
from app.timeutils import utc_now

EXPIRED_TOKEN_GRACE = timedelta(days=1)
BATCH_SIZE = 1000


async def purge_expired_refresh_tokens(db: AsyncSession) -> int:
    cutoff = utc_now() - EXPIRED_TOKEN_GRACE
    ids = list(
        await db.scalars(
            select(RefreshToken.id)
            .where(RefreshToken.expires_at < cutoff)
            .order_by(RefreshToken.expires_at)
            .limit(BATCH_SIZE)
        )
    )
    if not ids:
        return 0
    await db.execute(delete(RefreshToken).where(RefreshToken.id.in_(ids)))
    await db.commit()
    return len(ids)
