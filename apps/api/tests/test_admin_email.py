from app import admin_email, email_mfa
from tests.conftest import PASSWORD, bearer

PATH = "/api/v1/organization-settings/email"


def test_change(client, admin_tokens, teacher_tokens, monkeypatch):
    admin = bearer(admin_tokens)
    assert client.get(PATH, headers=bearer(teacher_tokens)).status_code == 403
    assert client.get(PATH, headers=admin).json()["email"] == "admin@example.edu"
    assert (
        client.patch(
            "/api/v1/admin/users/admin-a", headers=admin, json={"email": "new@example.edu"}
        ).status_code
        == 403
    )

    class Pending:
        async def set(self, key, value, ex):
            self.value = value
            assert ex == 300

        async def eval(self, script, n, key, value):
            if self.value != value:
                return 0
            self.value = None
            return 1

    redis = Pending()
    sent = []
    monkeypatch.setattr(admin_email, "get_redis", lambda: redis)
    monkeypatch.setattr(admin_email, "available", lambda: True)
    monkeypatch.setattr(
        email_mfa, "deliver", lambda address, code, change: sent.append((address, code, change))
    )

    def send(password):
        return client.post(
            PATH + "/request",
            headers=admin,
            json={"email": "new@example.edu", "password": password},
        )

    assert send("wrong").status_code == 422
    assert not sent
    assert send(PASSWORD).status_code == 200
    [(email, code, change)] = sent
    assert change and email == "new@example.edu"

    def confirm(email):
        return client.post(PATH + "/confirm", headers=admin, json={"email": email, "code": code})

    assert confirm("other@example.edu").status_code == 422
    assert client.get(PATH, headers=admin).json()["email"] == "admin@example.edu"
    assert confirm(email).status_code == 200
    assert client.get(PATH, headers=admin).status_code == 401
