"""Question bank names are unique per author, not per organization.

Every teacher has a personal bank with the same name; the organization-wide constraint let
only the first of them create it.
"""

import unicodedata

import sqlalchemy as sa
from alembic import op

revision = "20261223_0034"
down_revision = "20261221_0033"
branch_labels = None
depends_on = None

OLD, NEW = "uq_question_banks_org_name", "uq_question_banks_author_name"


def collation_key(name):
    """Equal for names that MySQL treats as equal: it ignores case and accents."""
    letters = unicodedata.normalize("NFKD", name.casefold())
    return "".join(letter for letter in letters if not unicodedata.combining(letter))


def upgrade():
    # The old names are unique per organization, hence also per author: no data changes.
    with op.batch_alter_table("question_banks") as batch:
        batch.create_unique_constraint(NEW, ["organization_id", "created_by", "name"])
        batch.drop_constraint(OLD, type_="unique")


def downgrade():
    # The previous schema cannot hold equal names of different authors: every bank but the
    # oldest gets a suffix (part of its id), the questions stay where they are.
    bind = op.get_bind()
    rows = bind.execute(
        sa.text("SELECT id, organization_id, name FROM question_banks ORDER BY created_at, id")
    ).all()
    seen = set()
    for bank_id, organization_id, name in rows:
        key = (organization_id, collation_key(name))
        if key in seen:
            bind.execute(
                sa.text("UPDATE question_banks SET name = :name WHERE id = :id"),
                {"name": f"{name[:240]} ({bank_id[:8]})", "id": bank_id},
            )
        seen.add(key)
    with op.batch_alter_table("question_banks") as batch:
        batch.create_unique_constraint(OLD, ["organization_id", "name"])
        batch.drop_constraint(NEW, type_="unique")
