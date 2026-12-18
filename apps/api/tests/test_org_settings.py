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
