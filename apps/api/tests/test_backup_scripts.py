"""infra/backup knows every table that owns stored objects and every deleted face reference.

``evidence-reconcile.sh --delete-orphans`` removes the objects no table refers to: a table missing
from its query means deleted photos of real people. The scripts themselves run on the closed stand
(stand_load.py)."""

from pathlib import Path

from app.models import Base

BACKUP = Path(__file__).resolve().parents[3] / "infra" / "backup"


def test_reconcile_asks_every_table_with_stored_objects():
    script = (BACKUP / "evidence-reconcile.sh").read_text()
    live, expected = script.split('"$work/live"')[0], script.split('"$work/live"')[1]
    owners = [t.name for t in Base.metadata.sorted_tables if "object_key" in t.columns]
    assert "face_references" in owners
    for table in owners:
        assert f".{table} WHERE" in live, table
        assert f".{table} WHERE" in expected.split('"$work/expected"')[0], table


def test_revoked_references_are_backed_up_and_applied_by_both_restores():
    assert "revoked_references >" in (BACKUP / "backup.sh").read_text()
    for name in ("restore.sh", "pitr.sh"):
        script = (BACKUP / name).read_text()
        assert script.index("collect_revocations ") < script.index("apply_revocations "), name
