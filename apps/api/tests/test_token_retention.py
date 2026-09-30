import asyncio
from datetime import timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import RefreshToken
from app.timeutils import utc_now
from app.token_retention import purge_expired_refresh_tokens


def test_expired_refresh_tokens_are_purged_after_grace(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async def scenario() -> tuple[int, set[str]]:
        now = utc_now()
        async with session_factory() as db:
            for token_id, expires_at in (
                ("old", now - timedelta(days=2)),
                ("recent", now - timedelta(hours=1)),
                ("live", now + timedelta(days=7)),
            ):
                db.add(
                    RefreshToken(
                        id=token_id,
                        user_id="student-a",
                        family_id=f"family-{token_id}",
                        token_hash=f"hash-{token_id}".ljust(64, "0"),
                        expires_at=expires_at,
                    )
                )
            await db.commit()
        async with session_factory() as db:
            removed = await purge_expired_refresh_tokens(db)
        async with session_factory() as db:
            left = set(
                await db.scalars(
                    select(RefreshToken.id).where(RefreshToken.id.in_(["old", "recent", "live"]))
                )
            )
        return removed, left

    removed, left = asyncio.run(scenario())
    assert removed == 1
    assert left == {"recent", "live"}
