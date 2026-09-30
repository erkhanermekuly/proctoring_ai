"""GET /sessions/{id}: выборка вопросов, серверный порядок, цели MATCHING, вложения,
блок proctoring и фильтрация баллов (F2b)."""

import asyncio
from datetime import datetime, timedelta
from types import SimpleNamespace

from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.config import get_settings
from app.delivery_view import delivery_question
from app.models import MediaFile, MediaKind
from app.session_rules import select_question_ids, shuffle_digest
from tests.conftest import FakeStorage, bearer
from tests.helpers import assign
from tests.helpers_delivery import (
    autosave,
    create_bank,
    create_exam,
    create_question,
    detail,
    load_session,
    open_session,
    running_exam,
    set_exam,
    set_session,
    start,
    student_question,
)


def fake_question(kind: str, option_count: int, content: dict | None = None) -> SimpleNamespace:
    options = [
        SimpleNamespace(id=f"opt-{index}", text=str(index), position=index)
        for index in range(option_count)
    ]
    return SimpleNamespace(
        id="q-1",
        question_type=kind,
        prompt="?",
        content_json=content,
        points=1,
        options=options,
    )


def test_ordering_and_matching_are_always_shuffled_and_positions_renumbered() -> None:
    for kind in ("ORDERING", "MATCHING"):
        question = fake_question(kind, 8, {"targets": [f"t{i}" for i in range(8)]})
        view = delivery_question("session-x", question, shuffle_options=False, attachments=[])
        expected = sorted(
            (f"opt-{index}" for index in range(8)),
            key=lambda option_id: shuffle_digest("session-x", "q-1", "options", option_id),
        )
        assert [option.id for option in view.options] == expected
        assert [option.position for option in view.options] == list(range(8))
    choice = delivery_question(
        "session-x", fake_question("SINGLE_CHOICE", 4), shuffle_options=False, attachments=[]
    )
    assert [option.id for option in choice.options] == [f"opt-{index}" for index in range(4)]


def test_matching_targets_keep_index_identity_and_content_is_whitelisted() -> None:
    question = fake_question(
        "MATCHING",
        3,
        {"targets": ["Astana", "Paris", "Tokyo"], "solution": "0-0, 1-1", "tolerance": 0},
    )
    view = delivery_question("session-y", question, shuffle_options=True, attachments=[])
    by_index = {target.index: target.text for target in view.targets}
    assert by_index == {0: "Astana", 1: "Paris", 2: "Tokyo"}
    order = sorted(range(3), key=lambda i: shuffle_digest("session-y", "q-1", "targets", str(i)))
    assert [target.index for target in view.targets] == order
    assert view.content_json == {"tolerance": 0}


def test_random_selection_is_deterministic_per_session() -> None:
    ids = [f"q{index}" for index in range(10)]
    first = select_question_ids("session-a", ids, 4)
    assert first == select_question_ids("session-a", ids, 4)
    assert first is not None and len(first) == 4
    assert first == [qid for qid in ids if qid in set(first)]  # авторский порядок
    assert select_question_ids("session-a", ids, None) is None
    assert select_question_ids("session-a", ids, 10) is None
    picks = {tuple(select_question_ids(f"session-{n}", ids, 4) or []) for n in range(20)}
    assert len(picks) > 1


def test_only_selected_questions_are_served_and_accepted(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    bank_id = create_bank(client, teacher_tokens)
    ids = [
        create_question(client, teacher_tokens, bank_id, "SHORT_TEXT", prompt=f"Q{index}")["id"]
        for index in range(5)
    ]
    exam_id = create_exam(client, teacher_tokens, ids, randomize_questions=True)
    set_exam(session_factory, exam_id, questions_per_attempt=3)
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    session_id = open_session(client, student_tokens, assignment_id)
    selected = load_session(session_factory, session_id).selected_question_ids
    assert selected is not None and len(selected) == 3 and set(selected) <= set(ids)
    before = detail(client, student_tokens, session_id)
    assert before["exam"]["question_count"] == 3
    assert before["exam"]["questions"] == []
    start(client, student_tokens, session_id)
    served = detail(client, student_tokens, session_id)["exam"]["questions"]
    assert {question["id"] for question in served} == set(selected)
    expected_order = sorted(selected, key=lambda qid: shuffle_digest(session_id, "questions", qid))
    assert [question["id"] for question in served] == expected_order
    other = next(qid for qid in ids if qid not in selected)
    rejected = autosave(client, student_tokens, session_id, other, "x", key="select-0001")
    assert rejected.status_code == 422
    assert rejected.json()["detail"]["code"] == "QUESTION_NOT_IN_SESSION"


def test_student_payload_hides_authoring_details(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    exam = running_exam(client, teacher_tokens, student_tokens, ["MATCHING", "NUMERIC"])
    snapshot = detail(client, student_tokens, exam["session_id"])
    matching = student_question(snapshot, exam["questions"]["MATCHING"]["id"])
    assert sorted(target["index"] for target in matching["targets"]) == [0, 1, 2]
    assert "targets" not in (matching["content_json"] or {})
    for field in ("correct_answer_json", "bank_id", "tags_json", "created_by"):
        assert field not in matching
        assert field not in snapshot["exam"]
    numeric = student_question(snapshot, exam["questions"]["NUMERIC"]["id"])
    assert numeric["content_json"] == {"tolerance": 0.01}
    assert snapshot["proctoring"]["mode"] == "HYBRID"
    assert set(snapshot["proctoring"]["detectors"]) == {
        "face",
        "objects",
        "audio",
        "head_pose",
        "browser",
    }
    assert snapshot["extra_time_minutes"] == 0
    # По умолчанию балл виден сразу после сдачи.
    assert snapshot["exam"]["results_visibility"] == "IMMEDIATE"
    assert "allowed_materials" in snapshot["exam"]


def test_question_attachments_get_media_urls_until_deadline_with_grace(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    storage: FakeStorage,
) -> None:
    exam = running_exam(client, teacher_tokens, student_tokens, ["SHORT_TEXT"])
    question_id = exam["questions"]["SHORT_TEXT"]["id"]
    storage.objects["tenant/org-a/questions/diagram.png"] = b"\x89PNG\r\n\x1a\nimage"

    async def add_attachment() -> None:
        async with session_factory() as db:
            db.add(
                MediaFile(
                    id="attachment-1",
                    organization_id="org-a",
                    kind=MediaKind.QUESTION_ATTACHMENT,
                    object_key="tenant/org-a/questions/diagram.png",
                    media_type="image/png",
                    filename="diagram.png",
                    size_bytes=13,
                    sha256="0" * 64,
                    uploaded_by="teacher-a",
                    question_id=question_id,
                )
            )
            await db.commit()

    asyncio.run(add_attachment())
    snapshot = detail(client, student_tokens, exam["session_id"])
    attachments = student_question(snapshot, question_id)["attachments"]
    assert [item["id"] for item in attachments] == ["attachment-1"]
    assert attachments[0]["url"].startswith("/api/v1/media/")
    deadline = load_session(session_factory, exam["session_id"]).server_deadline
    grace = timedelta(seconds=get_settings().submission_grace_seconds)
    expires = attachments[0]["expires_at"].replace("Z", "+00:00")
    assert abs(datetime.fromisoformat(expires) - (deadline + grace)) < timedelta(seconds=2)
    image = client.get(attachments[0]["url"])
    assert image.status_code == 200
    assert image.headers["content-type"] == "image/png"


def test_scores_follow_results_visibility(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    exam = running_exam(
        client,
        teacher_tokens,
        student_tokens,
        ["TRUE_FALSE", "ESSAY"],
        results_visibility="AFTER_GRADING",
    )
    session_id = exam["session_id"]
    tf_id = exam["questions"]["TRUE_FALSE"]["id"]
    essay_id = exam["questions"]["ESSAY"]["id"]
    assert autosave(client, student_tokens, session_id, tf_id, True, key="vis-0001").is_success
    assert autosave(client, student_tokens, session_id, essay_id, "Text", key="vis-0002").is_success
    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert submitted.status_code == 200
    # AFTER_GRADING: эссе ждёт ручной проверки — балл скрыт.
    assert submitted.json()["grading_status"] == "PENDING_MANUAL"
    assert submitted.json()["score_earned"] is None
    assert submitted.json()["score_possible"] is None
    assert detail(client, student_tokens, session_id)["score_earned"] is None
    listed = client.get("/api/v1/me/assignments", headers=bearer(student_tokens)).json()
    assert listed[0]["last_session"]["score_earned"] is None
    assert listed[0]["last_session"]["grading_status"] == "PENDING_MANUAL"

    session = load_session(session_factory, session_id)
    snapshot = {**(session.policy_snapshot or {}), "results_visibility": "IMMEDIATE"}
    set_session(session_factory, session_id, policy_snapshot=snapshot)
    immediate = detail(client, student_tokens, session_id)
    assert immediate["score_earned"] == 1
    assert immediate["score_possible"] == 2
    set_session(
        session_factory,
        session_id,
        policy_snapshot={**snapshot, "results_visibility": "HIDDEN"},
        grading_status="GRADED",
    )
    hidden = detail(client, student_tokens, session_id)
    assert hidden["score_earned"] is None and hidden["grading_status"] == "GRADED"


def test_questions_are_hidden_before_start_and_after_submit(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    exam = running_exam(client, teacher_tokens, student_tokens, ["SHORT_TEXT"])
    assert len(detail(client, student_tokens, exam["session_id"])["exam"]["questions"]) == 1
    client.post(f"/api/v1/sessions/{exam['session_id']}/submit", headers=bearer(student_tokens))
    after = detail(client, student_tokens, exam["session_id"])
    assert after["exam"]["questions"] == []
    assert after["exam"]["question_count"] == 1
