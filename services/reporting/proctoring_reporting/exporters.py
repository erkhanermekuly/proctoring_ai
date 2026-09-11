"""Экспортеры: CSV, XLSX (openpyxl), JSON, печатный HTML (для PDF через браузер)."""

from __future__ import annotations

import csv
import html
import io
import json
from datetime import date, datetime
from typing import Any


def _cell(v: Any) -> Any:
    if isinstance(v, datetime | date):
        return v.isoformat()
    if isinstance(v, dict | list | tuple):
        return json.dumps(v, ensure_ascii=False, default=str)
    return v


def to_csv(rows: list[dict[str, Any]], *, columns: list[str] | None = None) -> str:
    cols = columns or list(dict.fromkeys(k for r in rows for k in r.keys()))
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=cols, extrasaction="ignore", lineterminator="\n")
    w.writeheader()
    for r in rows:
        w.writerow({k: _cell(r.get(k)) for k in cols})
    return buf.getvalue()


def to_json(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, indent=2, default=str)


def to_xlsx(sheets: dict[str, list[dict[str, Any]]]) -> bytes:
    from openpyxl import Workbook
    from openpyxl.styles import Font

    wb = Workbook()
    wb.remove(wb.active)
    for name, rows in (sheets or {"Report": []}).items():
        ws = wb.create_sheet(title=str(name)[:31] or "Sheet")
        cols = list(dict.fromkeys(k for r in rows for k in r.keys()))
        if cols:
            ws.append(cols)
            for c in ws[1]:
                c.font = Font(bold=True)
        for r in rows:
            ws.append([_cell(r.get(k)) for k in cols])
        for i, col in enumerate(cols, start=1):
            width = max([len(str(col))] + [len(str(_cell(r.get(col)) or "")) for r in rows[:200]])
            ws.column_dimensions[ws.cell(row=1, column=i).column_letter].width = min(60, max(10, width + 2))
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


# ---------------------------------------------------------------------- HTML
_CSS = """
body{font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#111;margin:24px;font-size:13px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:22px 0 6px;border-bottom:1px solid #ccc;padding-bottom:3px}
table{border-collapse:collapse;width:100%;margin:6px 0}th,td{border:1px solid #ddd;padding:4px 6px;text-align:left;vertical-align:top;font-size:12px}
th{background:#f3f3f3}.kv td:first-child{font-weight:600;width:28%}.muted{color:#666;font-size:11px}.note{background:#fff8e1;border:1px solid #f0d58c;padding:6px;margin:8px 0}
@media print{body{margin:8mm}h2{page-break-after:avoid}table{page-break-inside:auto}tr{page-break-inside:avoid}}
"""


def _esc(v: Any) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "да" if v else "нет"
    if isinstance(v, float):
        return html.escape(f"{v:g}")
    if isinstance(v, dict | list | tuple):
        return html.escape(json.dumps(v, ensure_ascii=False, default=str))
    return html.escape(str(v))


def _kv_table(d: dict[str, Any]) -> str:
    rows = "".join(f"<tr><td>{_esc(k)}</td><td>{_esc(v)}</td></tr>" for k, v in d.items())
    return f'<table class="kv">{rows}</table>'


def _rows_table(rows: list[dict[str, Any]], columns: list[str] | None = None) -> str:
    if not rows:
        return '<p class="muted">нет данных</p>'
    cols = columns or list(dict.fromkeys(k for r in rows for k in r.keys()))
    head = "".join(f"<th>{_esc(c)}</th>" for c in cols)
    body = "".join("<tr>" + "".join(f"<td>{_esc(r.get(c))}</td>" for c in cols) + "</tr>" for r in rows)
    return f"<table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table>"


def _section(title: str, value: Any) -> str:
    if isinstance(value, list):
        body = _rows_table([v if isinstance(v, dict) else {"value": v} for v in value])
    elif isinstance(value, dict):
        body = _kv_table(value)
    else:
        body = f"<p>{_esc(value)}</p>"
    return f"<h2>{_esc(title)}</h2>{body}"


_TITLES = {
    "session": "Отчёт по экзаменационной сессии", "exam": "Отчёт по экзамену", "research": "Метрики научной оценки",
}
_LABELS = {
    "student": "Студент", "exam": "Экзамен", "session": "Сессия", "score": "Результат", "questions": "Вопросы", "identity_checks": "Идентификация",
    "risk": "Risk score", "verdict": "AI-вердикт (OpenProctorAI) и решение человека", "verdict_distribution": "Распределение вердиктов", "incidents": "Инциденты (academic)", "incident_summary": "Сводка по инцидентам", "technical": "Технические события",
    "risk_timeline": "Risk timeline", "evidence": "Evidence", "versions": "Версии policy / AI profile / моделей", "participants": "Участники",
    "scores": "Баллы", "risk_distribution": "Распределение risk", "sessions": "Сессии", "per_detector": "По детекторам", "overall": "Итого",
    "agreement_ai_human": "Согласие AI ↔ человек", "inter_rater": "Inter-rater agreement", "fusion": "Single-signal vs multimodal", "temporal_smoothing": "Temporal smoothing", "session_level": "Session-level",
}
_SKIP = {"report_type", "generated_at", "notes", "ground_truth"}


def to_html(report: dict[str, Any], *, title: str | None = None) -> str:
    kind = str(report.get("report_type") or "report")
    title = title or _TITLES.get(kind, "Отчёт")
    parts = [f"<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\"><title>{_esc(title)}</title><style>{_CSS}</style></head><body>"]
    parts.append(f"<h1>{_esc(title)}</h1><p class=\"muted\">Сформирован: {_esc(report.get('generated_at'))}. Все timestamps — UTC.</p>")
    for n in report.get("notes") or []:
        parts.append(f'<div class="note">{_esc(n)}</div>')
    if kind == "session":
        tech = report.get("technical") or {}
        for key in ("student", "exam", "session", "score", "versions"):
            if key in report:
                parts.append(_section(_LABELS[key], report[key]))
        parts.append(_section(_LABELS["questions"], report.get("questions") or []))
        parts.append(_section(_LABELS["identity_checks"], report.get("identity_checks") or []))
        parts.append(_section(_LABELS["risk"], report.get("risk") or {}))
        if "verdict" in report:
            verdict = dict(report.get("verdict") or {})
            if isinstance(verdict.get("type_counts"), dict):
                verdict["type_counts"] = "; ".join(f"{t}: {c}" for t, c in verdict["type_counts"].items())
            parts.append(_section(_LABELS["verdict"], verdict))
        parts.append(_section(_LABELS["incident_summary"], report.get("incident_summary") or {}))
        parts.append(_section(_LABELS["incidents"], [{k: v for k, v in i.items() if k != "reviews"} | {"reviews": "; ".join(f"{r.get('reviewer_role')}: {r.get('decision')}" for r in i.get("reviews") or [])} for i in report.get("incidents") or []]))
        parts.append(_section(_LABELS["technical"], (tech.get("incidents") or []) + (tech.get("events") or [])))
        if "evidence" in report:
            parts.append(_section(_LABELS["evidence"], report["evidence"]))
        parts.append(_section(_LABELS["risk_timeline"], report.get("risk_timeline") or []))
    else:
        for key, value in report.items():
            if key in _SKIP:
                continue
            parts.append(_section(_LABELS.get(key, key), value))
    parts.append("</body></html>")
    return "".join(parts)
