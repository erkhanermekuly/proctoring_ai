from sqlalchemy import select

from app.models import AuditLog, Organization
from tests.conftest import bearer

URL = "/api/v1/organization-settings"


async def test_admin_controls(
    client, admin_tokens, teacher_tokens, student_tokens, session_factory
):
    admin = bearer(admin_tokens)
    initial = client.get(URL, headers=admin).json()
    values = initial["values"]
    assert values == initial["defaults"]
    values["exam"]["duration"] = 42
    values["oral"]["total"] = 2
    data = {"revision": 0, "values": values}
    for token in (teacher_tokens, student_tokens):
        assert client.get(URL, headers=bearer(token)).status_code == 403
        assert client.put(URL, headers=bearer(token), json=data).status_code == 403
    values["oral"]["seconds"] = 31
    assert client.put(URL, headers=admin, json=data).status_code == 422
    values["oral"]["seconds"] = 12
    assert client.put(URL, headers=admin, json=data).status_code == 200
    assert client.put(URL, headers=admin, json=data).status_code == 409
    assert client.get(URL, headers=admin).json()["values"] == values
    defaults = client.get("/api/v1/exam-defaults", headers=bearer(teacher_tokens)).json()
    assert defaults == values["exam"]
    async with session_factory() as db:
        log = await db.scalar(
            select(AuditLog).where(AuditLog.action == "organization.settings.updated")
        )
        assert log.new_values == values
        assert not await db.scalar(
            select(Organization).where(
                Organization.id != log.organization_id, Organization.controls_revision != 0
            )
        )


def test_monitoring_snapshot(client, admin_tokens, student_tokens, teacher_tokens):
    from tests.helpers import assign, create_published_exam, start_session

    admin = bearer(admin_tokens)
    values = client.get(URL, headers=admin).json()["values"]
    controls = values["monitoring"]
    controls["events"]["PROCTOR_MANUAL"] = False

    def save(revision):
        return client.put(URL, headers=admin, json={"revision": revision, "values": values})

    assert save(0).status_code == 422
    del controls["events"]["PROCTOR_MANUAL"]
    controls["events"]["IDENTITY_MISMATCH"] = False
    controls["alerts"]["phone"] = False
    controls["delay"]["dark"] = 500
    assert save(0).status_code == 200
    exam = create_published_exam(client, teacher_tokens)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    sid = start_session(client, student_tokens, assignment)["session_id"]
    controls["alerts"]["phone"] = True
    assert save(1).status_code == 200
    snapshot = client.get("/api/v1/sessions/" + sid, headers=bearer(student_tokens)).json()[
        "proctoring"
    ]["monitoring"]
    assert snapshot["alerts"]["phone"] is False
    assert snapshot["delay"]["dark"] == 500
    assert not snapshot["events"]["IDENTITY_MISMATCH"]


def test_new_exam_follows_the_screen_setting(client, admin_tokens, teacher_tokens):
    """Without the field the exam takes the organisation's value, not a silent «off»: otherwise the
    proctor and the teacher see the camera but never the student's monitor."""
    admin, teacher = bearer(admin_tokens), bearer(teacher_tokens)
    draft = {
        "title": "Screen default",
        "starts_at": "2030-01-01T09:00:00Z",
        "ends_at": "2030-01-01T12:00:00Z",
        "duration_minutes": 60,
    }

    def created(**fields):
        response = client.post("/api/v1/exams", headers=teacher, json={**draft, **fields})
        assert response.status_code == 201, response.text
        return response.json()["requires_screen_share"]

    assert created() is True
    assert created(requires_screen_share=False) is False
    values = client.get(URL, headers=admin).json()["values"]
    values["exam"]["requiresScreenShare"] = False
    saved = client.put(URL, headers=admin, json={"revision": 0, "values": values})
    assert saved.status_code == 200
    assert created() is False
    assert created(requires_screen_share=True) is True
