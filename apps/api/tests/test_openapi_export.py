"""docs/api/openapi.json совпадает со схемой приложения (ТЗ §32).

Файл пишет apps/api/scripts/export_openapi.py; после изменения API его перегенерируют и
фиксируют вместе с кодом.
"""

import difflib
import importlib.util
from pathlib import Path
from types import ModuleType

import pytest

from app.main import app

EXPORTER = Path(__file__).resolve().parents[1] / "scripts" / "export_openapi.py"
DIFF_PREVIEW_LINES = 60


def load_exporter() -> ModuleType:
    spec = importlib.util.spec_from_file_location("export_openapi", EXPORTER)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_committed_openapi_matches_application() -> None:
    exporter = load_exporter()
    expected = exporter.render(app.openapi())
    output: Path = exporter.OUTPUT
    committed = output.read_text(encoding="utf-8") if output.exists() else ""
    if committed == expected:
        return
    diff = difflib.unified_diff(
        committed.splitlines(),
        expected.splitlines(),
        fromfile="docs/api/openapi.json (committed)",
        tofile="app.openapi()",
        lineterm="",
        n=1,
    )
    preview = "\n".join(line for _, line in zip(range(DIFF_PREVIEW_LINES), diff, strict=False))
    pytest.fail(
        "docs/api/openapi.json is out of date with the API schema. Regenerate it from the "
        f"repository root and commit the result:\n    {exporter.REGENERATE_COMMAND}\n\n{preview}",
        pytrace=False,
    )
