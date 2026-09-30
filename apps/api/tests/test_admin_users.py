from fastapi.testclient import TestClient

from tests.conftest import bearer


def test_user_listing_supports_role_filter_and_search(
    client: TestClient, admin_tokens: dict[str, str], teacher_tokens: dict[str, str]
) -> None:
    students = client.get("/api/v1/admin/users?role=student", headers=bearer(teacher_tokens))
    assert students.status_code == 200
    assert {item["id"] for item in students.json()["items"]} == {"student-a", "student-a2"}
    assert students.json()["total"] == 2
    assert all(role["code"] == "STUDENT" for u in students.json()["items"] for role in u["roles"])

    search = client.get("/api/v1/admin/users?q=proctor", headers=bearer(admin_tokens))
    assert [item["id"] for item in search.json()["items"]] == ["proctor-a"]

    paged = client.get("/api/v1/admin/users?limit=2&offset=2", headers=bearer(admin_tokens))
    assert len(paged.json()["items"]) == 2
    assert paged.json()["total"] == 7
    assert "password_hash" not in paged.text
    assert "$argon2" not in paged.text


def test_duplicate_user_returns_conflict(client: TestClient, admin_tokens: dict[str, str]) -> None:
    payload = {
        "email": "student-a@example.edu",
        "full_name": "Duplicate",
        "password": "a-secure-password-123",
        "role_codes": ["STUDENT"],
    }
    response = client.post("/api/v1/admin/users", headers=bearer(admin_tokens), json=payload)
    assert response.status_code == 409
