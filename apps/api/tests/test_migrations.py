"""Миграции применяются на пустую SQLite и дают схему, совпадающую с моделями."""

import os
import tempfile
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.config import Config

from app.models import Base

API_ROOT = Path(__file__).resolve().parents[1]


def test_alembic_upgrade_head_matches_models(monkeypatch) -> None:  # noqa: ANN001
    with tempfile.TemporaryDirectory() as directory:
        database = Path(directory) / "migrations.sqlite"
        url = f"sqlite:///{database}"
        monkeypatch.setenv("MIGRATION_DATABASE_URL", url)
        monkeypatch.chdir(API_ROOT)
        from app.config import get_settings

        get_settings.cache_clear()
        try:
            config = Config(str(API_ROOT / "alembic.ini"))
            config.set_main_option("script_location", str(API_ROOT / "migrations"))
            command.upgrade(config, "head")
            command.downgrade(config, "20260820_0011")
            command.upgrade(config, "head")
        finally:
            get_settings.cache_clear()
            os.environ.pop("MIGRATION_DATABASE_URL", None)

        engine = sa.create_engine(url)
        inspector = sa.inspect(engine)
        migrated_tables = set(inspector.get_table_names()) - {"alembic_version"}
        model_tables = set(Base.metadata.tables)
        assert migrated_tables == model_tables

        for table_name, table in Base.metadata.tables.items():
            migrated_columns = {
                column["name"]: column for column in inspector.get_columns(table_name)
            }
            assert set(migrated_columns) == {column.name for column in table.columns}, table_name
            for column in table.columns:
                migrated = migrated_columns[column.name]
                assert migrated["nullable"] == column.nullable, f"{table_name}.{column.name}"
            migrated_indexes = {
                tuple(index["column_names"]) for index in inspector.get_indexes(table_name)
            }
            migrated_uniques = {
                tuple(constraint["column_names"])
                for constraint in inspector.get_unique_constraints(table_name)
            }
            for index in table.indexes:
                columns = tuple(column.name for column in index.columns)
                assert columns in migrated_indexes | migrated_uniques, f"{table_name}:{columns}"
        engine.dispose()


def test_bank_names_per_author_can_be_rolled_back(monkeypatch, tmp_path) -> None:  # noqa: ANN001
    """0034: до неё название банка уникально в организации, после — у автора."""
    url = f"sqlite:///{tmp_path / 'banks.sqlite'}"
    monkeypatch.setenv("MIGRATION_DATABASE_URL", url)
    monkeypatch.chdir(API_ROOT)
    from app.config import get_settings

    get_settings.cache_clear()
    engine = sa.create_engine(url)

    def add(bank_id: str, author: str, name: str) -> None:
        with engine.begin() as connection:
            connection.execute(
                sa.text(
                    "INSERT INTO question_banks (id, organization_id, name, created_by, created_at)"
                    " VALUES (:id, 'org', :name, :author, :id)"
                ),
                {"id": bank_id, "author": author, "name": name},
            )

    def names() -> dict[str, str]:
        with engine.connect() as connection:
            rows = connection.execute(sa.text("SELECT id, name FROM question_banks"))
            return {row.id: row.name for row in rows}

    try:
        config = Config(str(API_ROOT / "alembic.ini"))
        config.set_main_option("script_location", str(API_ROOT / "migrations"))
        command.upgrade(config, "20261221_0033")
        add("bank-0001", "teacher-1", "Exam questions")
        with pytest.raises(sa.exc.IntegrityError):
            add("bank-0002", "teacher-2", "Exam questions")
        command.upgrade(config, "20261223_0034")
        add("bank-0002", "teacher-2", "Exam questions")
        with pytest.raises(sa.exc.IntegrityError):
            add("bank-0003", "teacher-2", "Exam questions")
        command.downgrade(config, "20261221_0033")
        assert names() == {"bank-0001": "Exam questions", "bank-0002": "Exam questions (bank-000)"}
        with pytest.raises(sa.exc.IntegrityError):
            add("bank-0004", "teacher-3", "Exam questions")
    finally:
        engine.dispose()
        get_settings.cache_clear()
