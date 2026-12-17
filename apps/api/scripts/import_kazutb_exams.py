"""Create draft KazUTB placement exams from the verified PDF transcriptions.

Run inside the API environment:
    python scripts/import_kazutb_exams.py --owner-id USER_ID --data-dir data/exams
A single transaction creates all missing variants. Existing imports are verified and skipped.
No students are assigned and no exams are published.
"""

import argparse
import asyncio
import json
from datetime import timedelta
from pathlib import Path

from sqlalchemy import select

from app.audit import add_audit_log
from app.db import SessionFactory, engine
from app.models import (
    AnswerOption,
    Exam,
    ExamQuestion,
    ExamSection,
    Question,
    QuestionBank,
    Role,
    User,
    UserRole,
    uuid_str,
)
from app.question_rules import question_problems
from app.schemas_exams import QuestionImportItem
from app.timeutils import utc_now


async def main(owner_id: str, data_dir: Path) -> None:
    documents = [
        json.loads((data_dir / f"kazutb-placement-{v}.json").read_text()) for v in range(1, 4)
    ]
    for doc in documents:
        if len(doc["questions"]) != 60:
            raise ValueError("Each variant must contain 60 questions")
        for n, raw in enumerate(doc["questions"], 1):
            item = QuestionImportItem.model_validate(raw)
            if (
                raw["number"] != n
                or len(item.options) != 4
                or question_problems(
                    item.question_type,
                    [o.text for o in item.options],
                    item.content,
                    item.correct_answer,
                )
            ):
                raise ValueError(f"Invalid question {n} in {doc['title']}")
    async with SessionFactory() as db, db.begin():
        owner = await db.get(User, owner_id)
        roles = await db.scalars(
            select(Role.code).join(UserRole).where(UserRole.user_id == owner_id)
        )
        if (
            owner is None
            or owner.status != "ACTIVE"
            or not set(roles) & {"TEACHER", "ADMINISTRATOR"}
        ):
            raise ValueError("An active teacher or administrator must own the exams")
        for doc in documents:
            existing = await db.scalar(
                select(Exam).where(
                    Exam.organization_id == owner.organization_id, Exam.title == doc["title"]
                )
            )
            if existing:
                matches = len(existing.questions) == len(doc["questions"]) and all(
                    question.prompt == raw["prompt"]
                    and question.question_type == raw["question_type"]
                    and question.correct_answer_json == raw["correct_answer"]
                    and float(question.points) == raw["points"]
                    and [o.text for o in question.options] == [o["text"] for o in raw["options"]]
                    for question, raw in zip(existing.questions, doc["questions"], strict=True)
                )
                if existing.created_by != owner_id or not matches:
                    raise ValueError(f"Conflicting exam: {doc['title']}")
                print(json.dumps({"status": "exists", "id": existing.id, "title": existing.title}))
                continue
            bank = await db.scalar(
                select(QuestionBank).where(
                    QuestionBank.organization_id == owner.organization_id,
                    QuestionBank.name == doc["title"],
                )
            )
            if bank:
                raise ValueError(f"Conflicting question bank: {doc['title']}")
            bank = QuestionBank(
                id=uuid_str(),
                organization_id=owner.organization_id,
                name=doc["title"],
                description=f"Source: {doc['source']}",
                created_by=owner_id,
            )
            db.add(bank)
            await db.flush()
            now = utc_now()
            exam = Exam(
                id=uuid_str(),
                organization_id=owner.organization_id,
                title=doc["title"],
                description=doc["description"],
                status="DRAFT",
                starts_at=now,
                ends_at=now + timedelta(days=30),
                duration_minutes=doc["duration_minutes"],
                allowed_materials="No dictionaries, phones or translation tools.",
                created_by=owner_id,
            )
            db.add(exam)
            await db.flush()
            sections = {}
            for position, title in enumerate(("Grammar", "Vocabulary", "Reading")):
                section = ExamSection(
                    id=uuid_str(), exam_id=exam.id, title=title, position=position
                )
                db.add(section)
                sections[title] = section.id
            await db.flush()
            for position, raw in enumerate(doc["questions"]):
                question = Question(
                    id=uuid_str(),
                    organization_id=owner.organization_id,
                    bank_id=bank.id,
                    question_type=raw["question_type"],
                    prompt=raw["prompt"],
                    correct_answer_json=raw["correct_answer"],
                    points=raw["points"],
                    tags_json=raw["tags"],
                    created_by=owner_id,
                    options=[
                        AnswerOption(text=o["text"], position=i)
                        for i, o in enumerate(raw["options"])
                    ],
                )
                db.add(question)
                await db.flush()
                db.add(
                    ExamQuestion(
                        exam_id=exam.id,
                        question_id=question.id,
                        section_id=sections[raw["section"]],
                        position=position,
                    )
                )
            add_audit_log(
                db,
                request=None,
                action="exam.created",
                object_type="exam",
                organization_id=owner.organization_id,
                actor_id=owner_id,
                object_id=exam.id,
                new_values={
                    "title": exam.title,
                    "status": "DRAFT",
                    "source": doc["source"],
                    "source_sha256": doc["source_sha256"],
                    "questions": 60,
                    "bank_id": bank.id,
                },
            )
            print(json.dumps({"status": "created", "id": exam.id, "title": exam.title}))
    await engine.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner-id", required=True)
    parser.add_argument("--data-dir", type=Path, default=Path("data/exams"))
    args = parser.parse_args()
    asyncio.run(main(args.owner_id, args.data_dir))
