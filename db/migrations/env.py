"""Alembic env: MySQL 8.x (production) / SQLite (локально). Использует MIGRATION_DATABASE_URL (привилегированная учётка)."""

from __future__ import annotations

import os
import sys
from logging.config import fileConfig
from pathlib import Path

from alembic import context
from sqlalchemy import engine_from_config, pool

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps" / "api"))

from app.core.config import settings  # noqa: E402
from app.core.db import Base  # noqa: E402
from app import models  # noqa: E402,F401

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)


def _sync_url() -> str:
    url = os.environ.get("MIGRATION_DATABASE_URL") or settings.migration_database_url or settings.database_url
    return url.replace("mysql+aiomysql", "mysql+pymysql").replace("sqlite+aiosqlite", "sqlite")


target_metadata = Base.metadata


def render_item(type_: str, obj, autogen_context):  # noqa: ANN001, ANN201
    """UTCDateTime (TypeDecorator) рендерим как переносимый sa.DateTime()."""
    if type_ == "type" and obj.__class__.__name__ == "UTCDateTime":
        return "sa.DateTime()"
    return False


def run_migrations_offline() -> None:
    context.configure(url=_sync_url(), target_metadata=target_metadata, literal_binds=True, dialect_opts={"paramstyle": "named"}, compare_type=True, render_as_batch=_sync_url().startswith("sqlite"), render_item=render_item)
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    cfg = config.get_section(config.config_ini_section) or {}
    cfg["sqlalchemy.url"] = _sync_url()
    connectable = engine_from_config(cfg, prefix="sqlalchemy.", poolclass=pool.NullPool)
    with connectable.connect() as connection:
        # render_item и здесь: иначе autogenerate в online-режиме пишет app.core.db.UTCDateTime() (NameError в миграции)
        context.configure(connection=connection, target_metadata=target_metadata, compare_type=True, render_as_batch=_sync_url().startswith("sqlite"), render_item=render_item)
        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
