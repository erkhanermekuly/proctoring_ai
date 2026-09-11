"""Тесты adapter layer (ТЗ §19, ADR-008): без сети — MockTransport, mock LDAP Connection, локальные ключи."""

from __future__ import annotations

import asyncio
import json
import time

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from proctoring_integrations import AdapterError, AdapterUnavailable, ExternalUser, ResultPush, get_adapter, resolve_secrets
from proctoring_integrations.email import ConsoleEmailProvider, SmtpEmailProvider
from proctoring_integrations.ldap import LdapAdapter
from proctoring_integrations.lti import CLAIM, LtiAdapter
from proctoring_integrations.oidc import OidcAdapter
from proctoring_integrations.platonus import MockPlatonusAdapter, PlatonusAdapter
from proctoring_integrations.saml import SamlAdapter
from proctoring_integrations.sms import ConsoleSmsProvider, HttpSmsProvider


def run(coro):
    return asyncio.run(coro)


# ------------------------------------------------------------------ registry
def test_registry_and_secrets(monkeypatch, tmp_path):
    monkeypatch.setenv("PLATONUS_TOKEN", "tok-1")
    assert resolve_secrets("env:PLATONUS_TOKEN")["token"] == "tok-1"
    monkeypatch.setenv("OIDC_JSON", json.dumps({"client_secret": "cs"}))
    assert resolve_secrets("env:OIDC_JSON") == {"client_secret": "cs"}
    p = tmp_path / "s.json"
    p.write_text('{"bind_password": "pw"}')
    assert resolve_secrets(f"file:{p}") == {"bind_password": "pw"}
    assert resolve_secrets("env:MISSING_VAR_X") == {}
    with pytest.raises(AdapterError):
        resolve_secrets("vault:abc")
    assert isinstance(get_adapter("platonus", {"mock": True}), MockPlatonusAdapter)
    assert isinstance(get_adapter("platonus", {"base_url": "https://platonus.example"}, secret_ref="env:PLATONUS_TOKEN"), PlatonusAdapter)
    assert isinstance(get_adapter("smtp", {}), ConsoleEmailProvider)
    assert isinstance(get_adapter("sms", {}), ConsoleSmsProvider)
    with pytest.raises(AdapterUnavailable):
        get_adapter("unknown", {})
    assert "tok-1" not in repr(get_adapter("platonus", {"base_url": "https://x"}, {"token": "tok-1"}))


# ------------------------------------------------------------------ platonus
def test_platonus_rest_pagination_and_mapping():
    calls = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(str(req.url))
        assert req.headers["Authorization"] == "Bearer tok"
        if req.url.path == "/api/ping":
            return httpx.Response(200, json={"ok": True})
        if req.url.path == "/api/students":
            page = int(req.url.params["page"])
            items = [{"id": f"p{page}{i}", "email": f"S{page}{i}@EX.EDU", "fullName": f"N {page}{i}", "studentId": f"ID{page}{i}", "groupCode": "IS-21"} for i in range(2)]
            return httpx.Response(200, json={"items": items if page <= 2 else [], "total": 4})
        if req.url.path == "/api/groups":
            return httpx.Response(200, json=[{"id": "g1", "code": "IS-21", "name": "ИС-21"}])
        if req.url.path == "/api/disciplines":
            return httpx.Response(200, json={"data": [{"id": "d1", "code": "CS301", "title": "Arch"}]})
        if req.url.path == "/api/exams":
            return httpx.Response(200, json={"results": [{"id": "e1", "title": "Final", "disciplineId": "d1", "durationMinutes": "60"}]})
        if req.url.path == "/api/results":
            body = json.loads(req.content)
            return httpx.Response(200, json={"accepted": len(body["results"])})
        return httpx.Response(500)

    a = PlatonusAdapter({"base_url": "https://platonus.example/", "page_size": 2}, {"token": "tok"}, transport=httpx.MockTransport(handler))
    assert run(a.test_connection())["ok"]
    students = run(a.fetch_students())
    assert len(students) == 4 and students[0].email == "s10@ex.edu" and students[0].group_codes == ["IS-21"] and students[0].student_id == "ID10"
    assert run(a.fetch_groups())[0].code == "IS-21"
    assert run(a.fetch_disciplines())[0].title == "Arch"
    ex = run(a.fetch_exams())[0]
    assert ex.course_external_id == "d1" and ex.duration_minutes == 60
    res = run(a.push_results([ResultPush("p10", "e1", 8, 10, 80.0, "COMPLETED")]))
    assert res == {"pushed": 1, "accepted": 1, "rejected": []}
    run(a.close())

    def bad(req: httpx.Request) -> httpx.Response:
        return httpx.Response(503)

    with pytest.raises(AdapterError):
        run(PlatonusAdapter({"base_url": "https://x"}, transport=httpx.MockTransport(bad)).fetch_groups())


def test_mock_platonus_deterministic():
    a = MockPlatonusAdapter({})
    s = run(a.fetch_students())
    assert len(s) == 4 and s[0].external_id == "p-001" and run(a.fetch_students(group_code="CS-22"))
    assert len(run(a.fetch_groups())) == 2 and len(run(a.fetch_disciplines())) == 2 and len(run(a.fetch_exams(course_external_id="d-101"))) == 1
    assert run(a.push_results([ResultPush("p-001", "e-1001", 1, 1, 100, "COMPLETED")]))["accepted"] == 1 and a.pushed


# ------------------------------------------------------------------ ldap
class FakeConn:
    users = {"cn=Ivan,ou=users,dc=ex": {"mail": ["Ivan@ex.edu"], "displayName": ["Иван"], "sAMAccountName": ["ivan"], "objectGUID": ["{guid-1}"], "memberOf": ["cn=IS-21,ou=groups,dc=ex"], "employeeNumber": ["S1"], "department": []}}
    groups = {"cn=IS-21,ou=groups,dc=ex": {"cn": ["IS-21"], "description": ["ИС-21"], "objectGUID": ["{g-1}"]}}
    passwords = {"cn=Ivan,ou=users,dc=ex": "secret"}

    def __init__(self, user, password):
        if user and user in self.passwords and self.passwords[user] != password:
            raise RuntimeError("invalid credentials")
        self.entries = []

    def search(self, base, flt, attributes=None, size_limit=0):
        src = self.groups if "objectClass=group" in flt else self.users
        self.entries = []
        for dn, attrs in src.items():
            if "sAMAccountName=" in flt:
                wanted = flt.split("sAMAccountName=")[1].split(")")[0]
                if attrs.get("sAMAccountName", [None])[0] != wanted and attrs.get("mail", [None])[0] != wanted:
                    continue
            self.entries.append({**attrs, "dn": dn})

    def unbind(self):
        return True


def test_ldap_requires_tls():
    with pytest.raises(AdapterError):
        LdapAdapter({"server_url": "ldap://dc.example", "base_dn": "dc=ex"})
    LdapAdapter({"server_url": "ldap://dc.example", "base_dn": "dc=ex", "start_tls": True})


def test_ldap_search_and_authenticate():
    a = LdapAdapter({"server_url": "ldaps://dc.example", "base_dn": "dc=ex", "bind_dn": "cn=svc,dc=ex"}, {"bind_password": "x"}, connection_factory=FakeConn)
    users = run(a.search_users())
    assert len(users) == 1 and users[0].email == "ivan@ex.edu" and users[0].group_codes == ["IS-21"] and users[0].external_id == "guid-1" and users[0].student_id == "S1"
    groups = run(a.search_groups())
    assert groups[0].code == "IS-21" and groups[0].name == "ИС-21"
    u = run(a.authenticate("ivan", "secret"))
    assert u.username == "ivan"
    with pytest.raises(AdapterError):
        run(a.authenticate("ivan", "wrong"))
    with pytest.raises(AdapterError):
        run(a.authenticate("nobody", "x"))
    assert run(a.test_connection())["tls"] is True


# ------------------------------------------------------------------ oidc
def _rsa():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
    pub = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
    pub.update({"kid": "k1", "alg": "RS256", "use": "sig"})
    return pem, pub


def test_oidc_flow_with_mock_idp():
    pem, pub = _rsa()
    disc = {"issuer": "https://idp", "authorization_endpoint": "https://idp/auth", "token_endpoint": "https://idp/token", "userinfo_endpoint": "https://idp/userinfo", "jwks_uri": "https://idp/jwks"}
    id_token = jwt.encode({"iss": "https://idp", "aud": "cid", "sub": "u1", "email": "U1@example.edu", "nonce": "n1", "exp": int(time.time()) + 300, "iat": int(time.time())}, pem, algorithm="RS256", headers={"kid": "k1"})

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.path.endswith("openid-configuration"):
            return httpx.Response(200, json=disc)
        if req.url.path == "/token":
            assert b"code_verifier=" in req.content and b"code=abc" in req.content
            return httpx.Response(200, json={"access_token": "at", "token_type": "Bearer", "id_token": id_token})
        if req.url.path == "/userinfo":
            return httpx.Response(200, json={"sub": "u1", "email": "u1@example.edu", "name": "User One", "groups": ["IS-21"], "roles": ["staff"]})
        return httpx.Response(404)

    class JwkClient:
        def get_signing_key_from_jwt(self, token):
            from jwt import PyJWK

            return PyJWK.from_dict(pub)

    a = OidcAdapter({"issuer": "https://idp", "client_id": "cid", "role_map": {"staff": "teacher"}}, {"client_secret": "s"}, transport=httpx.MockTransport(handler))
    a._jwk_client = JwkClient()
    url = run(a.authorization_url(state="st", nonce="n1", redirect_uri="https://app/cb", code_verifier="v" * 43))
    assert "state=st" in url and "nonce=n1" in url and "code_challenge=" in url and url.startswith("https://idp/auth?")
    tokens = run(a.exchange_code("abc", redirect_uri="https://app/cb", code_verifier="v" * 43, nonce="n1"))
    assert tokens["id_claims"]["sub"] == "u1"
    user = run(a.userinfo(tokens))
    assert user.email == "u1@example.edu" and user.full_name == "User One" and user.group_codes == ["IS-21"] and user.roles == ["teacher"]
    with pytest.raises(AdapterError):
        run(a.exchange_code("abc", redirect_uri="https://app/cb", code_verifier="v" * 43, nonce="other"))


# ------------------------------------------------------------------ saml
def test_saml_unavailable_without_lib_and_mapping():
    a = SamlAdapter({"sp": {"entity_id": "sp", "acs_url": "https://app/acs"}, "idp": {"entity_id": "idp", "sso_url": "https://idp/sso"}})
    try:
        import onelogin.saml2  # noqa: F401
    except ImportError:
        with pytest.raises(AdapterUnavailable):
            a.metadata()
    u = a.map_attributes({"email": ["A@ex.edu"], "displayName": ["A"], "uid": ["u-1"], "groups": ["IS-21"]})
    assert u.email == "a@ex.edu" and u.group_codes == ["IS-21"]


# ------------------------------------------------------------------ lti
def test_lti_login_init_launch_and_jwks():
    pem, pub = _rsa()
    tool_pem, _ = _rsa()
    a = LtiAdapter({"issuer": "https://moodle", "client_id": "tool-1", "deployment_ids": ["dep-1"], "auth_login_url": "https://moodle/mod/lti/auth.php", "jwks_url": "https://moodle/mod/lti/certs.php", "launch_url": "https://app/api/v1/integrations/lti/launch", "kid": "tool-k"}, {"private_key_pem": tool_pem})
    url = a.login_init_url({"iss": "https://moodle", "login_hint": "42", "target_link_uri": "https://app/api/v1/integrations/lti/launch", "lti_message_hint": "h"}, state="st", nonce="n")
    assert url.startswith("https://moodle/mod/lti/auth.php?") and "response_mode=form_post" in url and "nonce=n" in url and "lti_message_hint=h" in url
    with pytest.raises(AdapterError):
        a.login_init_url({"iss": "https://other", "login_hint": "1"}, state="s", nonce="n")
    claims = {
        "iss": "https://moodle", "aud": "tool-1", "sub": "user-7", "email": "T@ex.edu", "name": "Teacher", "nonce": "n", "exp": int(time.time()) + 300, "iat": int(time.time()),
        CLAIM + "deployment_id": "dep-1", CLAIM + "message_type": "LtiResourceLinkRequest", CLAIM + "version": "1.3.0",
        CLAIM + "roles": ["http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor"], CLAIM + "custom": {"exam_id": "exam-1"},
    }
    token = jwt.encode(claims, pem, algorithm="RS256", headers={"kid": "k1"})

    class JwkClient:
        def get_signing_key_from_jwt(self, t):
            from jwt import PyJWK

            return PyJWK.from_dict(pub)

    a._jwk_client = JwkClient()
    launch = a.validate_launch(token, nonce="n")
    assert launch["exam_id"] == "exam-1" and launch["role"] == "teacher" and launch["email"] == "t@ex.edu" and launch["sub"] == "user-7"
    with pytest.raises(AdapterError):
        a.validate_launch(token, nonce="bad")
    bad = jwt.encode({**claims, CLAIM + "deployment_id": "dep-x"}, pem, algorithm="RS256", headers={"kid": "k1"})
    with pytest.raises(AdapterError):
        a.validate_launch(bad, nonce="n")
    jwks = a.jwks()
    assert jwks["keys"][0]["kid"] == "tool-k" and jwks["keys"][0]["kty"] == "RSA" and "d" not in jwks["keys"][0]
    assertion = a.sign_client_assertion("https://moodle/token")
    assert jwt.get_unverified_header(assertion)["kid"] == "tool-k"


# ------------------------------------------------------------------ email / sms
def test_email_and_sms_providers():
    c = ConsoleEmailProvider()
    assert run(c.send_email("a@ex.edu", "Subj", "Body"))["status"] == "sent" and c.sent[0]["to"] == "a@ex.edu"
    s = SmtpEmailProvider({"host": "smtp.example", "port": 587, "tls": True, "from": "noreply@ex.edu"}, {"username": "u", "password": "p"})
    msg = s.build_message("a@ex.edu", "Subj", "Body", html="<b>Body</b>")
    assert msg["From"] == "noreply@ex.edu" and msg.get_body(("html",)) is not None
    with pytest.raises(AdapterError):
        SmtpEmailProvider({})
    sms_c = ConsoleSmsProvider()
    assert run(sms_c.send_sms("+7700", "hi"))["status"] == "sent"
    seen = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["auth"] = req.headers.get("Authorization")
        seen["body"] = json.loads(req.content)
        return httpx.Response(200, json={"id": "m-1"})

    h = HttpSmsProvider({"url": "https://sms.example/send", "headers": {"Authorization": "Bearer {token}", "Content-Type": "application/json"}, "body": {"phone": "{to}", "message": "{text}", "sender": "{sender}"}}, {"token": "tk"}, transport=httpx.MockTransport(handler))
    res = run(h.send_sms("+7700", "Код 123"))
    assert res["message_id"] == "m-1" and seen["auth"] == "Bearer tk" and seen["body"] == {"phone": "+7700", "message": "Код 123", "sender": "Proctoring"}
    assert "tk" not in json.dumps(h.config)
    assert isinstance(ExternalUser("1", "a@b", "n").to_dict(), dict)
