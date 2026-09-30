"""Автосохранение: форма value по типу вопроса, идемпотентность, heartbeat (F2b)."""

from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers_delivery import (
    QUESTION_BODIES,
    autosave,
    detail,
    load_session,
    running_exam,
    set_session,
    student_question,
)

ALL_TYPES = list(QUESTION_BODIES)


@pytest.fixture
def exam(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> dict:
    return running_exam(client, teacher_tokens, student_tokens, ALL_TYPES)


def option_ids(detail_json: dict, question_id: str) -> list[str]:
    return [item["id"] for item in student_question(detail_json, question_id)["options"]]


def valid_values(detail_json: dict, questions: dict[str, dict]) -> dict[str, object]:
    ids = {kind: option_ids(detail_json, question["id"]) for kind, question in questions.items()}
    return {
        "SINGLE_CHOICE": ids["SINGLE_CHOICE"][0],
        "MULTIPLE_CHOICE": ids["MULTIPLE_CHOICE"][:2],
        "TRUE_FALSE": False,
        "ORDERING": list(reversed(ids["ORDERING"])),
        "MATCHING": {ids["MATCHING"][0]: 2, ids["MATCHING"][1]: 0},
        "NUMERIC": 3.14,
        "FILL_IN_THE_BLANK": "h2o",
        "SHORT_TEXT": "Astana",
        "ESSAY": "Honest work.",
    }


def test_every_type_accepts_its_canonical_value_and_null(
    client: TestClient, student_tokens: dict[str, str], exam: dict
) -> None:
    session_id, questions = exam["session_id"], exam["questions"]
    values = valid_values(detail(client, student_tokens, session_id), questions)
    for index, (kind, value) in enumerate(values.items()):
        saved = autosave(
            client,
            student_tokens,
            session_id,
            questions[kind]["id"],
            value,
            key=f"okay-{index:04d}",
        )
        assert saved.status_code == 200, (kind, saved.text)
        assert saved.json()["value"] == value
        cleared = autosave(
            client,
            student_tokens,
            session_id,
            questions[kind]["id"],
            None,
            key=f"clear-{index:04d}",
            expected_version=1,
        )
        assert cleared.status_code == 200, (kind, cleared.text)
        assert cleared.json()["version"] == 2


@pytest.mark.parametrize(
    ("kind", "bad", "reason"),
    [
        ("SINGLE_CHOICE", 1, "expected_option_id"),
        ("SINGLE_CHOICE", "not-an-option", "unknown_option"),
        ("MULTIPLE_CHOICE", [[0], [2]], "expected_option_ids"),
        ("MULTIPLE_CHOICE", [0, 2], "expected_option_ids"),
        ("MULTIPLE_CHOICE", ["foreign"], "unknown_option"),
        ("TRUE_FALSE", 1, "expected_boolean"),
        ("TRUE_FALSE", "true", "expected_boolean"),
        ("ORDERING", [1, 2, 0], "expected_option_ids"),
        ("ORDERING", ["foreign"], "expected_permutation"),
        ("MATCHING", [0, 1], "expected_mapping"),
        ("MATCHING", {"foreign": 0}, "unknown_option"),
        ("NUMERIC", "3.14", "expected_number"),
        ("NUMERIC", True, "expected_number"),
        ("FILL_IN_THE_BLANK", 42, "expected_text"),
        ("ESSAY", {"text": "x"}, "expected_text"),
        ("IMAGE_FILE", {"name": "a.png"}, "expected_file"),
        ("IMAGE_FILE", "a.png", "expected_file"),
    ],
)
def test_malformed_values_are_rejected_with_reason(
    client: TestClient, student_tokens: dict[str, str], exam: dict, kind: str, bad, reason: str
) -> None:
    response = autosave(
        client,
        student_tokens,
        exam["session_id"],
        exam["questions"][kind]["id"],
        bad,
        key="bad-0001",
    )
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "ANSWER_INVALID"
    assert response.json()["detail"]["reason"] == reason


def test_option_ids_must_belong_to_the_question(
    client: TestClient, student_tokens: dict[str, str], exam: dict
) -> None:
    session_id, questions = exam["session_id"], exam["questions"]
    snapshot = detail(client, student_tokens, session_id)
    foreign = option_ids(snapshot, questions["MULTIPLE_CHOICE"]["id"])[0]
    single = autosave(
        client,
        student_tokens,
        session_id,
        questions["SINGLE_CHOICE"]["id"],
        foreign,
        key="own-0001",
    )
    assert single.status_code == 422
    assert single.json()["detail"]["reason"] == "unknown_option"
    matching = option_ids(snapshot, questions["MATCHING"]["id"])
    out_of_range = autosave(
        client,
        student_tokens,
        session_id,
        questions["MATCHING"]["id"],
        {matching[0]: 3},
        key="own-0002",
    )
    assert out_of_range.json()["detail"]["reason"] == "unknown_target"
    ordering = option_ids(snapshot, questions["ORDERING"]["id"])
    partial = autosave(
        client,
        student_tokens,
        session_id,
        questions["ORDERING"]["id"],
        ordering[:2],
        key="own-0003",
    )
    assert partial.json()["detail"]["reason"] == "expected_permutation"


def test_idempotent_replay_is_checked_before_the_deadline(
    client: TestClient,
    student_tokens: dict[str, str],
    exam: dict,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    session_id = exam["session_id"]
    question_id = exam["questions"]["SHORT_TEXT"]["id"]
    first = autosave(client, student_tokens, session_id, question_id, "Astana", key="replay-0001")
    assert first.status_code == 200
    set_session(session_factory, session_id, server_deadline=utc_now() - timedelta(minutes=5))
    replay = autosave(client, student_tokens, session_id, question_id, "Astana", key="replay-0001")
    assert replay.status_code == 200, replay.text
    assert replay.json() == first.json()
    late = autosave(
        client,
        student_tokens,
        session_id,
        question_id,
        "Almaty",
        key="replay-0002",
        expected_version=1,
    )
    assert late.status_code == 409
    assert late.json()["detail"]["code"] == "SESSION_DEADLINE_PASSED"
    reused = autosave(client, student_tokens, session_id, question_id, "Almaty", key="replay-0001")
    assert reused.status_code == 409
    assert reused.json()["detail"]["code"] == "IDEMPOTENCY_KEY_REUSED"


def test_replay_after_submit_returns_the_stored_answer(
    client: TestClient, student_tokens: dict[str, str], exam: dict
) -> None:
    session_id = exam["session_id"]
    question_id = exam["questions"]["ESSAY"]["id"]
    first = autosave(client, student_tokens, session_id, question_id, "Essay", key="submit-0001")
    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert submitted.status_code == 200
    replay = autosave(client, student_tokens, session_id, question_id, "Essay", key="submit-0001")
    assert replay.status_code == 200
    assert replay.json()["version"] == first.json()["version"]
    changed = autosave(
        client,
        student_tokens,
        session_id,
        question_id,
        "Other",
        key="submit-0002",
        expected_version=1,
    )
    assert changed.status_code == 409
    assert changed.json()["detail"]["code"] == "SESSION_NOT_WRITABLE"


def test_autosave_refreshes_the_heartbeat(
    client: TestClient,
    student_tokens: dict[str, str],
    exam: dict,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    session_id = exam["session_id"]
    stale = utc_now() - timedelta(minutes=10)
    set_session(session_factory, session_id, last_heartbeat_at=stale)
    saved = autosave(
        client, student_tokens, session_id, exam["questions"]["ESSAY"]["id"], "x", key="beat-0001"
    )
    assert saved.status_code == 200
    assert load_session(session_factory, session_id).last_heartbeat_at > stale + timedelta(
        minutes=9
    )


def test_version_conflict_reports_current_version(
    client: TestClient, student_tokens: dict[str, str], exam: dict
) -> None:
    session_id = exam["session_id"]
    question_id = exam["questions"]["SHORT_TEXT"]["id"]
    assert autosave(client, student_tokens, session_id, question_id, "a", key="ver-0001").is_success
    stale = autosave(client, student_tokens, session_id, question_id, "b", key="ver-0002")
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "ANSWER_VERSION_CONFLICT"
    assert stale.json()["detail"]["current_version"] == 1
