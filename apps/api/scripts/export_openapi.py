"""Экспорт схемы OpenAPI в docs/api/openapi.json (ТЗ §32).

Запуск из корня репозитория:

    .venv/bin/python apps/api/scripts/export_openapi.py

Схема строится ``app.openapi()`` без запуска сервера и без подключения к MySQL, Redis и MinIO.
В production API не публикует схему и не стартует без настроенных секретов, поэтому экспорт
выполняется с ``APP_ENV=development``; название, версия и префикс API берутся из значений по
умолчанию ``app.config.Settings``, а не из окружения или ``.env``. Вывод стабилен: ключи
отсортированы, отступ 2, UTF-8 без экранирования, перевод строки в конце. Совпадение файла со
схемой приложения проверяет ``apps/api/tests/test_openapi_export.py``.
"""

import json
import os
import sys
from pathlib import Path
from typing import Any

API_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = API_ROOT.parents[1]
OUTPUT = REPO_ROOT / "docs" / "api" / "openapi.json"
REGENERATE_COMMAND = ".venv/bin/python apps/api/scripts/export_openapi.py"
# Настройки, которые попадают в схему: info.title, info.version и префикс путей.
SCHEMA_SETTINGS = ("app_name", "app_version", "api_prefix")


def render(schema: dict[str, Any]) -> str:
    """Текст файла: одинаковая схема всегда даёт побайтно одинаковый результат."""
    return json.dumps(schema, ensure_ascii=False, indent=2, sort_keys=True) + "\n"


def build_schema() -> dict[str, Any]:
    """Схема приложения; окружение задаётся до первого импорта ``app.main``."""
    if str(API_ROOT) not in sys.path:
        sys.path.insert(0, str(API_ROOT))
    from app.config import Settings

    os.environ["APP_ENV"] = "development"
    for name in SCHEMA_SETTINGS:
        os.environ[name.upper()] = str(Settings.model_fields[name].default)

    from app.main import app

    return app.openapi()


def main() -> None:
    schema = build_schema()
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(render(schema), encoding="utf-8")
    print(f"{OUTPUT.relative_to(REPO_ROOT)}: {len(schema.get('paths', {}))} paths")


if __name__ == "__main__":
    main()
