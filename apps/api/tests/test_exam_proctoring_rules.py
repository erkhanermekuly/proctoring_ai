"""Правила прокторинга экзамена (exams.proctoring_json): проверка схемы, нормализация,
приоритет над политикой в снимке попытки, приспособления поверх правил экзамена."""

from fastapi.testclient import TestClient

from tests.conftest import bearer
from tests.helpers import start_session
from tests.helpers_exams import make_bank, make_exam, make_question

ALL_ON = {"face": True, "objects": True, "audio": True, "head_pose": True, "browser": True}


def _activate_policy(client: TestClient, admin_tokens: dict[str, str], **body: object) -> dict:
    created = client.post("/api/v1/policies", headers=bearer(admin_tokens), json=body)
    assert created.status_code == 201, created.text
    activated = client.post(
        f"/api/v1/policies/{created.json()['id']}/activate", headers=bearer(admin_tokens)
    )
    assert activated.status_code == 200, activated.text
    return activated.json()


def _attempt_proctoring(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    exam_id: str,
    **assignment: object,
) -> dict:
    assigned = client.post(
        f"/api/v1/exams/{exam_id}/assignments",
        headers=bearer(teacher_tokens),
        json={"student_ids": ["student-a"], **assignment},
    )
    assert assigned.status_code == 201, assigned.text
    session_id = start_session(client, student_tokens, assigned.json()[0]["id"])["session_id"]
    detail = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens))
    assert detail.status_code == 200, detail.text
    return detail.json()["proctoring"]


def test_rules_are_normalized_and_validated(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    headers = bearer(teacher_tokens)
    exam = make_exam(
        client,
        teacher_tokens,
        [],
        publish=False,
        proctoring={
            "mode": "FULL_AI",
            "risk_profile": "STRICT",
            "detectors": {"audio": False},
            "offline_action": "PAUSE",
            # Веса без профиля CUSTOM не сохраняются.
            "risk_weights": {"PHONE_DETECTED": 0.2},
        },
    )
    assert exam["proctoring"] == {
        "disable_ai": False,
        "mode": "FULL_AI",
        "risk_profile": "STRICT",
        "detectors": {**ALL_ON, "audio": False},
        "require_fullscreen": True,
        "allow_copy_paste": False,
        "offline_action": "PAUSE",
        "offline_terminate_minutes": 15,
        "risk_weights": {},
    }
    listed = client.get("/api/v1/exams", headers=headers)
    assert listed.status_code == 200, listed.text
    assert (
        next(item for item in listed.json() if item["id"] == exam["id"])["proctoring"]["mode"]
        == "FULL_AI"
    )

    for bad in (
        {"mode": "WHATEVER"},
        {"detectors": {"keyboard": True}},
        {"risk_profile": "CUSTOM", "risk_weights": {"NOT_A_SIGNAL": 0.5}},
        {"offline_terminate_minutes": 0},
    ):
        rejected = client.patch(
            f"/api/v1/exams/{exam['id']}", headers=headers, json={"proctoring": bad}
        )
        assert rejected.status_code == 422, bad
        detail = rejected.json()["detail"]
        assert detail["code"] == "EXAM_PROCTORING_INVALID"
        assert detail["fields"], detail

    custom = client.patch(
        f"/api/v1/exams/{exam['id']}",
        headers=headers,
        json={"proctoring": {"risk_profile": "CUSTOM", "risk_weights": {"PHONE_DETECTED": 0.25}}},
    )
    assert custom.status_code == 200, custom.text
    assert custom.json()["proctoring"]["risk_weights"] == {"PHONE_DETECTED": 0.25}
    assert custom.json()["proctoring"]["mode"] == "HYBRID"

    cleared = client.patch(
        f"/api/v1/exams/{exam['id']}", headers=headers, json={"proctoring": None}
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["proctoring"] is None
    assert client.get(f"/api/v1/exams/{exam['id']}", headers=headers).json()["proctoring"] is None


def test_attempt_takes_exam_rules_over_the_policy(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    _activate_policy(
        client,
        admin_tokens,
        name="Strict manual",
        mode="MANUAL",
        risk_profile="STRICT",
        settings={"retention_days": 45, "offline_action": "TERMINATE", "require_fullscreen": False},
    )
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")

    by_policy = make_exam(client, teacher_tokens, [question["id"]])
    inherited = _attempt_proctoring(client, teacher_tokens, student_tokens, by_policy["id"])
    assert inherited["mode"] == "MANUAL" and inherited["detectors"]["face"] is False
    assert inherited["offline_action"] == "TERMINATE" and inherited["require_fullscreen"] is False

    own = make_exam(
        client,
        teacher_tokens,
        [question["id"]],
        proctoring={
            "mode": "HYBRID",
            "risk_profile": "LOW",
            "detectors": {"objects": False},
            "offline_action": "PAUSE",
        },
    )
    effective = client.get(
        "/api/v1/policies/effective",
        headers=bearer(teacher_tokens),
        params={"exam_id": own["id"]},
    )
    assert effective.status_code == 200, effective.text
    # Политика остаётся основой (её показывает экран правил), правила экзамена — отдельно.
    assert effective.json()["source"] == "ACTIVE" and effective.json()["mode"] == "MANUAL"
    assert effective.json()["exam_rules"]["mode"] == "HYBRID"
    assert effective.json()["exam_rules"]["detectors"]["objects"] is False

    attempt = _attempt_proctoring(client, teacher_tokens, student_tokens, own["id"])
    assert attempt["mode"] == "HYBRID"
    assert attempt["detectors"] == {**ALL_ON, "objects": False}
    assert attempt["offline_action"] == "PAUSE" and attempt["offline_terminate_minutes"] is None
    assert attempt["require_fullscreen"] is True
    # Срок хранения записей экзамен не задаёт — он берётся из политики организации.
    assert attempt["evidence_retention_days"] == 45


def test_accommodations_and_manual_mode_apply_over_exam_rules(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")
    hybrid = make_exam(
        client, teacher_tokens, [question["id"]], proctoring={"detectors": {"audio": False}}
    )
    attempt = _attempt_proctoring(
        client,
        teacher_tokens,
        student_tokens,
        hybrid["id"],
        accommodations={"disabled_detectors": ["face"], "note": "screen reader"},
    )
    assert attempt["detectors"] == {**ALL_ON, "audio": False, "face": False}

    manual = make_exam(client, teacher_tokens, [question["id"]], proctoring={"mode": "MANUAL"})
    attempt = _attempt_proctoring(client, teacher_tokens, student_tokens, manual["id"])
    assert attempt["mode"] == "MANUAL"
    assert attempt["detectors"] == {**dict.fromkeys(ALL_ON, False), "browser": True}


def test_risk_defaults_are_readable_by_exam_authors(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    allowed = client.get("/api/v1/policies/risk-defaults", headers=bearer(teacher_tokens))
    assert allowed.status_code == 200, allowed.text
    assert "PHONE_DETECTED" in allowed.json()["weights"]
    forbidden = client.get("/api/v1/policies/risk-defaults", headers=bearer(student_tokens))
    assert forbidden.status_code == 403


def test_disable_ai_preserves_mode_browser_and_detector_preferences(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")
    for mode in ("HYBRID", "FULL_AI", "RECORDED_REVIEW", "MANUAL"):
        exam = make_exam(
            client,
            teacher_tokens,
            [question["id"]],
            proctoring={"mode": mode, "disable_ai": True, "detectors": ALL_ON},
        )
        assert exam["proctoring"]["disable_ai"] is True
        assert exam["proctoring"]["detectors"] == ALL_ON
        effective = _attempt_proctoring(client, teacher_tokens, student_tokens, exam["id"])
        assert effective["mode"] == mode
        assert effective["detectors"] == {
            "face": False,
            "objects": False,
            "audio": False,
            "head_pose": False,
            "browser": True,
        }
        assert effective["require_fullscreen"] is True


def test_disable_ai_can_be_inherited_and_overridden(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    _activate_policy(
        client, admin_tokens, name="AI disabled", mode="HYBRID", settings={"disable_ai": True}
    )
    effective_policy = client.get("/api/v1/policies/effective", headers=bearer(teacher_tokens))
    assert effective_policy.json()["detectors"]["face"] is False
    assert effective_policy.json()["settings"]["disable_ai"] is True
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")
    inherited = make_exam(client, teacher_tokens, [question["id"]])
    assert not _attempt_proctoring(client, teacher_tokens, student_tokens, inherited["id"])[
        "detectors"
    ]["face"]
    own = make_exam(
        client,
        teacher_tokens,
        [question["id"]],
        proctoring={"disable_ai": False, "detectors": {"audio": False}},
    )
    detectors = _attempt_proctoring(client, teacher_tokens, student_tokens, own["id"])["detectors"]
    assert detectors == {**ALL_ON, "audio": False}
