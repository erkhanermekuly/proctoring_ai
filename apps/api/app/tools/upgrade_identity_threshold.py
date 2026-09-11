"""Разовое обновление порога сверки лица 0.6 → 0.4 после перехода на face-api.js (ADR-022).

    python -m app.tools.upgrade_identity_threshold --dry-run   # показать, что изменится
    python -m app.tools.upgrade_identity_threshold             # применить (новые версии политик + аудит)

Логика и ограничения — app/services/threshold_upgrade.py. Повторный запуск ничего не меняет.
"""

from __future__ import annotations

import argparse
import asyncio

from app.core.db import get_session_factory
from app.services.threshold_upgrade import LEGACY_THRESHOLD, NEW_THRESHOLD, upgrade_identity_threshold


async def _run(dry_run: bool, legacy: float, new: float) -> None:
    async with get_session_factory()() as db:
        report = await upgrade_identity_threshold(db, legacy=legacy, new=new, dry_run=dry_run)
        if dry_run:
            await db.rollback()
        else:
            await db.commit()
    mode = "ПРОВЕРКА (без изменений)" if dry_run else "ПРИМЕНЕНО"
    print(f"Порог сверки лица {legacy} → {new}: {mode}")
    print(f"  политики организаций: {len(report.policies)}")
    for p in report.policies:
        print(f"    · {p['name']}: {p['old_version']} → {p['new_version']} (экзаменов: {p['exams']})")
    print(f"  экзамены переведены на новую версию: {len(report.exams)}")
    print(f"  неначатые сессии на новой шкале: {len(report.sessions)}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Порог сверки лица 0.6 → 0.4 (ADR-022)")
    parser.add_argument("--dry-run", action="store_true", help="только показать изменения")
    parser.add_argument("--from", dest="legacy", type=float, default=LEGACY_THRESHOLD)
    parser.add_argument("--to", dest="new", type=float, default=NEW_THRESHOLD)
    args = parser.parse_args()
    asyncio.run(_run(args.dry_run, args.legacy, args.new))


if __name__ == "__main__":
    main()
