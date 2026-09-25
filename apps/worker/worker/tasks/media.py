"""Evidence: верификация загрузок (ТЗ §16)."""

from __future__ import annotations

from sqlalchemy import select

from worker.celery_app import celery_app
from worker.tasks._async import run_with_db


@celery_app.task(name="worker.tasks.media.verify_upload", bind=True, max_retries=5, default_retry_delay=30)
def verify_upload(self, media_id: str) -> dict:  # noqa: ANN001
    from app.models.proctoring import MediaFile
    from app.services.media import verify_upload as _verify

    async def _run(db):  # noqa: ANN001, ANN202
        m = (await db.execute(select(MediaFile).where(MediaFile.id == media_id))).scalar_one_or_none()
        if m is None:
            return {"media_id": media_id, "status": "missing"}
        m = await _verify(db, m)
        return {"media_id": m.id, "status": m.status.value, "sha256_verified": m.sha256_verified}

    try:
        return run_with_db(_run)
    except Exception as exc:  # noqa: BLE001
        raise self.retry(exc=exc) from exc


@celery_app.task(name="worker.tasks.media.verify_pending_uploads")
def verify_pending_uploads() -> dict:
    from app.core.states import MediaStatus
    from app.models.proctoring import MediaFile
    from app.services.media import verify_upload as _verify

    async def _run(db):  # noqa: ANN001, ANN202
        rows = (await db.execute(select(MediaFile).where(MediaFile.status == MediaStatus.UPLOADED).limit(200))).scalars().all()
        out = {"checked": len(rows), "verified": 0, "failed": 0, "expired": 0}
        for m in rows:
            m = await _verify(db, m)
            out["verified" if m.status == MediaStatus.VERIFIED else "failed"] += 1 if m.status in (MediaStatus.VERIFIED, MediaStatus.FAILED) else 0

        # Загрузка была начата (presign), но не завершена: клип не доехал. Раньше такие записи
        # висели в PENDING бесконечно и выглядели как доставленное доказательство (ADR-017).
        from datetime import timedelta

        from app.core.config import settings
        from app.core.time import utcnow

        deadline = utcnow() - timedelta(minutes=settings.pending_upload_timeout_minutes)
        stale = (await db.execute(select(MediaFile).where(MediaFile.status == MediaStatus.PENDING, MediaFile.created_at < deadline).limit(500))).scalars().all()
        for m in stale:
            m.status = MediaStatus.FAILED
            db.add(m)
            out["expired"] += 1
        return out

    return run_with_db(_run)
