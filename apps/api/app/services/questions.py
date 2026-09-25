"""Банки вопросов и вопросы (ТЗ §8, §11): CRUD, импорт/экспорт, статистика качества."""

from __future__ import annotations

import csv
import io
import json
import math
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.errors import Forbidden, NotFound, ValidationFailed
from ..core.states import SessionStatus
from ..models.exam import AnswerOption, ExamSession, Question, QuestionBank, QuestionType, StudentAnswer
from ..schemas.questions import BankCreate, BankUpdate, QuestionCreate, QuestionUpdate, validate_question_config


def _can_edit(user: CurrentUser, bank: QuestionBank) -> bool:
    return bank.owner_id == user.id or user.is_admin()


# ---------------------------------------------------------------------- banks
async def list_banks(db: AsyncSession, user: CurrentUser, *, course_id: str | None = None, include_archived: bool = False) -> list[tuple[QuestionBank, int]]:
    stmt = select(QuestionBank, func.count(Question.id)).outerjoin(Question, Question.bank_id == QuestionBank.id).where(QuestionBank.organization_id == user.organization_id)
    if course_id:
        stmt = stmt.where(QuestionBank.course_id == course_id)
    if not include_archived:
        stmt = stmt.where(QuestionBank.is_archived.is_(False))
    stmt = stmt.group_by(QuestionBank.id).order_by(QuestionBank.title)
    return [(b, int(c)) for b, c in (await db.execute(stmt)).all()]


async def get_bank(db: AsyncSession, user: CurrentUser, bank_id: str) -> QuestionBank:
    bank = (await db.execute(select(QuestionBank).where(QuestionBank.id == bank_id, QuestionBank.organization_id == user.organization_id))).scalar_one_or_none()
    if bank is None:
        raise NotFound("Банк вопросов не найден")
    return bank


async def create_bank(db: AsyncSession, user: CurrentUser, data: BankCreate) -> QuestionBank:
    bank = QuestionBank(organization_id=user.organization_id, owner_id=user.id, **data.model_dump())
    db.add(bank)
    await db.flush()
    await write_audit(db, action="question_bank.create", object_type="question_bank", object_id=bank.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values=data.model_dump(), ip=user.ip)
    return bank


async def update_bank(db: AsyncSession, user: CurrentUser, bank_id: str, data: BankUpdate) -> QuestionBank:
    bank = await get_bank(db, user, bank_id)
    if not _can_edit(user, bank):
        raise Forbidden("Редактировать банк может только владелец или администратор")
    changes = data.model_dump(exclude_unset=True)
    old = {k: getattr(bank, k) for k in changes}
    for k, v in changes.items():
        setattr(bank, k, v)
    db.add(bank)
    await write_audit(db, action="question_bank.update", object_type="question_bank", object_id=bank.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=changes, ip=user.ip)
    return bank


# ------------------------------------------------------------------ questions
async def list_questions(
    db: AsyncSession, user: CurrentUser, bank_id: str, *, question_type: str | None = None, category: str | None = None, tag: str | None = None,
    difficulty: int | None = None, search: str | None = None, include_inactive: bool = False, page: int = 1, page_size: int = 50,
) -> tuple[list[Question], int]:
    await get_bank(db, user, bank_id)
    stmt = select(Question).where(Question.bank_id == bank_id)
    if not include_inactive:
        stmt = stmt.where(Question.is_active.is_(True))
    if question_type:
        stmt = stmt.where(Question.question_type == question_type)
    if category:
        stmt = stmt.where(Question.category == category)
    if difficulty:
        stmt = stmt.where(Question.difficulty == difficulty)
    if search:
        stmt = stmt.where(Question.text.ilike(f"%{search}%"))
    if tag:
        # JSON-массив тегов: переносимый фильтр по подстроке
        stmt = stmt.where(func.cast(Question.tags, __import__("sqlalchemy").String).ilike(f'%"{tag}"%'))
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = (await db.execute(stmt.options(selectinload(Question.options)).order_by(Question.created_at).offset((page - 1) * page_size).limit(page_size))).scalars().all()
    return list(rows), total


async def get_question(db: AsyncSession, user: CurrentUser, question_id: str) -> Question:
    q = (await db.execute(select(Question).options(selectinload(Question.options)).where(Question.id == question_id, Question.organization_id == user.organization_id))).scalar_one_or_none()
    if q is None:
        raise NotFound("Вопрос не найден")
    return q


def _apply_options(question: Question, options: list[dict[str, Any]]) -> None:
    question.options.clear()
    for idx, o in enumerate(options):
        question.options.append(AnswerOption(text=o["text"], is_correct=bool(o.get("is_correct")), order_index=idx, match_key=o.get("match_key"), payload=o.get("payload")))


async def create_question(db: AsyncSession, user: CurrentUser, bank_id: str, data: QuestionCreate) -> Question:
    bank = await get_bank(db, user, bank_id)
    if not _can_edit(user, bank):
        raise Forbidden("Добавлять вопросы может только владелец банка или администратор")
    payload = data.model_dump(exclude={"options"})
    q = Question(organization_id=user.organization_id, bank_id=bank.id, created_by=user.id, **payload)
    _apply_options(q, [o.model_dump() for o in data.options])
    db.add(q)
    await db.flush()
    await write_audit(db, action="question.create", object_type="question", object_id=q.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"bank_id": bank.id, "type": data.question_type.value}, ip=user.ip)
    return await get_question(db, user, q.id)


async def update_question(db: AsyncSession, user: CurrentUser, question_id: str, data: QuestionUpdate) -> Question:
    q = await get_question(db, user, question_id)
    bank = await get_bank(db, user, q.bank_id)
    if not _can_edit(user, bank):
        raise Forbidden("Редактировать вопросы может только владелец банка или администратор")
    changes = data.model_dump(exclude_unset=True)
    options = changes.pop("options", None)
    cfg = changes.get("config", q.config) or {}
    opts_for_validation = options if options is not None else [{"text": o.text, "is_correct": o.is_correct} for o in q.options]
    try:
        validate_question_config(q.question_type, cfg, opts_for_validation)
    except ValueError as exc:
        raise ValidationFailed(str(exc)) from exc
    old = {k: getattr(q, k) for k in changes}
    for k, v in changes.items():
        setattr(q, k, v)
    if options is not None:
        _apply_options(q, options)
    q.version += 1
    db.add(q)
    await db.flush()
    await write_audit(db, action="question.update", object_type="question", object_id=q.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=old, new_values=changes, ip=user.ip)
    return await get_question(db, user, q.id)


async def delete_question(db: AsyncSession, user: CurrentUser, question_id: str) -> None:
    q = await get_question(db, user, question_id)
    bank = await get_bank(db, user, q.bank_id)
    if not _can_edit(user, bank):
        raise Forbidden("Удалять вопросы может только владелец банка или администратор")
    # ответы студентов держатся на вопросе с ON DELETE CASCADE: удалить отвеченный вопрос —
    # значит стереть ответы из уже проведённых экзаменов, поэтому он только деактивируется
    answered = (await db.execute(select(func.count()).select_from(StudentAnswer).where(StudentAnswer.question_id == q.id))).scalar_one()
    if answered:
        q.is_active = False
        db.add(q)
        await write_audit(db, action="question.deactivate", object_type="question", object_id=q.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"reason": "has_answers", "answers": int(answered)}, ip=user.ip)
        return
    await write_audit(db, action="question.delete", object_type="question", object_id=q.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values={"text": q.text[:200]}, ip=user.ip)
    await db.delete(q)
    await db.flush()


# ----------------------------------------------------------- import / export
def question_to_dict(q: Question) -> dict[str, Any]:
    return {
        "question_type": q.question_type.value, "text": q.text, "explanation": q.explanation, "category": q.category, "tags": q.tags or [],
        "difficulty": q.difficulty, "default_points": q.default_points, "config": q.config or {}, "media_url": q.media_url,
        "options": [{"text": o.text, "is_correct": o.is_correct, "match_key": o.match_key, "payload": o.payload} for o in sorted(q.options, key=lambda o: o.order_index)],
    }


async def export_bank(db: AsyncSession, user: CurrentUser, bank_id: str, fmt: str = "json") -> tuple[bytes, str, str]:
    bank = await get_bank(db, user, bank_id)
    rows, _ = await list_questions(db, user, bank_id, page=1, page_size=10000)
    if fmt == "csv":
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["question_type", "text", "category", "tags", "difficulty", "default_points", "config_json", "options_json", "explanation", "media_url"])
        for q in rows:
            d = question_to_dict(q)
            w.writerow([d["question_type"], d["text"], d["category"] or "", "|".join(d["tags"]), d["difficulty"], d["default_points"], json.dumps(d["config"], ensure_ascii=False), json.dumps(d["options"], ensure_ascii=False), d["explanation"] or "", d["media_url"] or ""])
        return buf.getvalue().encode("utf-8-sig"), "text/csv; charset=utf-8", f"bank-{bank.id}.csv"
    data = {"bank": {"title": bank.title, "description": bank.description, "categories": bank.categories}, "questions": [question_to_dict(q) for q in rows]}
    return json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8"), "application/json", f"bank-{bank.id}.json"


def _parse_import(content: bytes, fmt: str) -> list[dict[str, Any]]:
    if fmt == "csv":
        text = content.decode("utf-8-sig")
        out = []
        for row in csv.DictReader(io.StringIO(text)):
            out.append({
                "question_type": row.get("question_type"), "text": row.get("text"), "category": row.get("category") or None,
                "tags": [t for t in (row.get("tags") or "").split("|") if t], "difficulty": int(row.get("difficulty") or 3),
                "default_points": float(row.get("default_points") or 1), "config": json.loads(row.get("config_json") or "{}"),
                "options": json.loads(row.get("options_json") or "[]"), "explanation": row.get("explanation") or None, "media_url": row.get("media_url") or None,
            })
        return out
    doc = json.loads(content.decode("utf-8"))
    return doc["questions"] if isinstance(doc, dict) else doc


async def import_bank(db: AsyncSession, user: CurrentUser, bank_id: str, content: bytes, fmt: str) -> dict[str, Any]:
    bank = await get_bank(db, user, bank_id)
    if not _can_edit(user, bank):
        raise Forbidden("Импортировать вопросы может только владелец банка или администратор")
    try:
        items = _parse_import(content, fmt)
    except Exception as exc:  # noqa: BLE001
        raise ValidationFailed(f"Не удалось разобрать файл импорта: {exc}") from exc
    created, skipped, errors = 0, 0, []
    for idx, item in enumerate(items):
        try:
            data = QuestionCreate(**item)
        except Exception as exc:  # noqa: BLE001
            skipped += 1
            errors.append({"row": idx + 1, "error": str(exc)[:300]})
            continue
        q = Question(organization_id=user.organization_id, bank_id=bank.id, created_by=user.id, **data.model_dump(exclude={"options"}))
        _apply_options(q, [o.model_dump() for o in data.options])
        db.add(q)
        created += 1
    await db.flush()
    await write_audit(db, action="question_bank.import", object_type="question_bank", object_id=bank.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, details={"created": created, "skipped": skipped, "format": fmt}, ip=user.ip)
    return {"created": created, "skipped": skipped, "errors": errors}


# ------------------------------------------------------------------ statistics
async def question_stats(db: AsyncSession, user: CurrentUser, question_id: str) -> dict[str, Any]:
    """p-value (доля верных) и discrimination (корреляция балла за вопрос с итоговым баллом сессии)."""
    q = await get_question(db, user, question_id)
    stmt = (
        select(StudentAnswer, ExamSession.score, ExamSession.max_score)
        .join(ExamSession, ExamSession.id == StudentAnswer.session_id)
        .where(StudentAnswer.question_id == q.id, ExamSession.status == SessionStatus.COMPLETED)
    )
    rows = (await db.execute(stmt)).all()
    xs, ys = [], []
    correct = 0
    for ans, score, max_score in rows:
        s = ans.manual_score if ans.manual_score is not None else ans.auto_score
        if s is None or not ans.max_points:
            continue
        ratio = s / ans.max_points
        xs.append(ratio)
        ys.append((score or 0) / max_score if max_score else 0.0)
        if ratio >= 0.999:
            correct += 1
    n = len(xs)
    result: dict[str, Any] = {"question_id": q.id, "attempts": n, "correct": correct, "mean_score_ratio": None, "p_value": None, "discrimination": None}
    if n:
        result["mean_score_ratio"] = sum(xs) / n
        result["p_value"] = correct / n
    if n >= 3:
        mx, my = sum(xs) / n, sum(ys) / n
        cov = sum((x - mx) * (y - my) for x, y in zip(xs, ys, strict=True))
        vx = math.sqrt(sum((x - mx) ** 2 for x in xs))
        vy = math.sqrt(sum((y - my) ** 2 for y in ys))
        result["discrimination"] = cov / (vx * vy) if vx > 0 and vy > 0 else None
    return result


__all__ = ["QuestionType"]
