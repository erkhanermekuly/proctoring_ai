from types import SimpleNamespace

from fastapi.testclient import TestClient

from app.risk_engine import WEIGHTS, calculate_risk
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, event, start_session


def phone(confidence: float = 1.0) -> SimpleNamespace:
    return SimpleNamespace(event_type="PHONE_DETECTED", confidence=confidence, quality_score=1)


def test_custom_weights_override_defaults_only_for_given_signals() -> None:
    default = calculate_risk([phone()], profile="CUSTOM")
    lowered = calculate_risk([phone()], profile="CUSTOM", weights={"PHONE_DETECTED": 0.1})
    assert default.score == calculate_risk([phone()], profile="BALANCED").score
    assert lowered.score < default.score
    assert lowered.factors[0]["event_type"] == "PHONE_DETECTED"


def create_policy(client: TestClient, tokens: dict[str, str], settings: dict) -> dict:
    response = client.post(
        "/api/v1/policies",
        headers=bearer(tokens),
        json={"name": "Custom", "mode": "HYBRID", "risk_profile": "CUSTOM", "settings": settings},
    )
    return {"status": response.status_code, "body": response.json()}


def test_policy_accepts_only_known_signals_with_weights_in_range(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    defaults = client.get("/api/v1/policies/risk-defaults", headers=bearer(admin_tokens))
    assert defaults.status_code == 200
    assert defaults.json()["weights"] == WEIGHTS

    created = create_policy(client, admin_tokens, {"risk_weights": {"PHONE_DETECTED": 0.9}})
    assert created["status"] == 201, created
    assert created["body"]["settings_json"]["risk_weights"] == {"PHONE_DETECTED": 0.9}

    for bad in ({"CAMERA_LOST": 0.5}, {"NOT_A_SIGNAL": 0.5}, {"PHONE_DETECTED": 1.5}):
        rejected = create_policy(client, admin_tokens, {"risk_weights": bad})
        assert rejected["status"] == 422, bad
        assert rejected["body"]["detail"]["code"] == "POLICY_SETTINGS_INVALID"


def test_session_uses_custom_weights_from_policy_snapshot(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    def phone_risk() -> float:
        exam = create_published_exam(client, teacher_tokens, with_essay=False)
        session_id = start_session(
            client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
        )["session_id"]
        posted = client.post(
            f"/api/v1/sessions/{session_id}/events",
            headers=bearer(student_tokens),
            json={"events": [event(1, "PHONE_DETECTED", source="client_ai", confidence=0.9)]},
        )
        assert posted.status_code == 200, posted.text
        risk = client.get(f"/api/v1/sessions/{session_id}/risk", headers=bearer(teacher_tokens))
        assert risk.status_code == 200, risk.text
        return risk.json()["score"]

    policy = create_policy(client, admin_tokens, {"risk_weights": {"PHONE_DETECTED": 0.05}})
    assert policy["status"] == 201, policy
    activated = client.post(
        f"/api/v1/policies/{policy['body']['id']}/activate", headers=bearer(admin_tokens)
    )
    assert activated.status_code == 200, activated.text
    custom_score = phone_risk()

    balanced = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={"name": "Balanced", "mode": "HYBRID", "risk_profile": "BALANCED"},
    )
    assert balanced.status_code == 201, balanced.text
    client.post(f"/api/v1/policies/{balanced.json()['id']}/activate", headers=bearer(admin_tokens))
    assert custom_score < phone_risk()
