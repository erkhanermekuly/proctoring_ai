# Миграции БД (Alembic)

Каталог по ТЗ §33 (`db/migrations`). Конфигурация — `apps/api/alembic.ini`.

```bash
cd apps/api
uv run alembic upgrade head                      # применить
uv run alembic revision --autogenerate -m "..."  # новая миграция (сверьте diff!)
uv run alembic downgrade -1
```

Правила (ТЗ §26, §31):
- миграции проверяются в CI на MySQL 8 (job `migration-test`) и на production-like staging;
- runtime API использует ограниченный `DATABASE_URL`; DDL выполняется только через `MIGRATION_DATABASE_URL`;
- все timestamps — `DATETIME(6)` в UTC; идентификаторы — `CHAR(36)` UUID.

## Особенности автогенерации

- `env.py` рендерит `UTCDateTime` (TypeDecorator) как переносимый `sa.DateTime()` (`render_item`).
- После `alembic revision --autogenerate` выполните `python db/migrations/fix_downgrade.py db/migrations/versions/<файл>.py`: MySQL не позволяет удалять индексы, используемые внешними ключами, поэтому `downgrade()` переписывается в набор `drop_table` в обратном порядке создания.
- Проверка: `alembic upgrade head && alembic downgrade base && alembic upgrade head && alembic check` — выполняется в CI (job `migration-test`) на MySQL 8.4.
- Начальная миграция `20260909_*_initial_schema.py` создаёт 43 таблицы (ТЗ §20) и проверена на MySQL 8.4.
