"""Регрессии аудита безопасности (2026-10-20): каждая проверка — исправленная уязвимость."""

import asyncio
import ipaddress
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app import auth_api
from app.config import get_settings
from app.integrations_api import pinned_target
from app.models import AuditLog, ExamSession, SessionStatus, User
from app.rate_limit import MemoryRateLimiter
from app.schemas import classify_ip_address
from app.timeutils import utc_now
from tests.conftest import PASSWORD, bearer
from tests.helpers_delivery import run_db
from tests.helpers_exams import make_bank, make_exam, make_question, run_attempt
from tests.helpers_proctoring import ai_event, create_clip, post_events, running_session
from tests.test_lms_integration import launch_payload, lms, put_exam, signed  # noqa: F401
from tests.test_teacher_groups import create_group

LARGE = 1024 * 1024 + 1


# --- Большое тело без токена: 401 до разбора JSON (DoS памяти API) ---------------------------


def test_anonymous_large_body_is_rejected_before_it_is_read(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    body = b'{"a":"' + b"x" * LARGE + b'"}'
    json_type = {"Content-Type": "application/json"}
    anonymous = client.post("/api/v1/sessions/s1/evidence", content=body, headers=json_type)
    assert anonymous.status_code == 401
    assert anonymous.json() == {"detail": "Invalid authentication credentials"}
    forged = client.post(
        "/api/v1/sessions/s1/evidence",
        content=body,
        headers={**json_type, "Authorization": "Bearer not-a-token"},
    )
    assert forged.status_code == 401
    # Тело без длины (chunked) — та же проверка.
    chunked = client.post(
        "/api/v1/sessions/s1/evidence", content=iter([body[:10], body[10:]]), headers=json_type
    )
    assert chunked.status_code == 401
    # С действительным токеном запрос доходит до маршрута.
    allowed = client.post(
        "/api/v1/question-banks/missing/import",
        content=body,
        headers={**json_type, **bearer(teacher_tokens)},
    )
    assert allowed.status_code != 401
    # Серверный API LMS проверяет подпись тела сам (не токен пользователя).
    lms_call = client.put("/api/v1/integrations/lms/exams/x", content=body, headers=json_type)
    assert lms_call.status_code == 401
    assert lms_call.json()["detail"]["code"] == "LMS_SIGNATURE_INVALID"


# --- Преподаватель не получает чужих студентов (пароль, удаление) --------------------------


def test_teacher_cannot_take_over_a_student_they_did_not_create(
    client: TestClient, teacher_tokens: dict[str, str], admin_tokens: dict[str, str]
) -> None:
    group_id = create_group(client, teacher_tokens, "ИС-91")["id"]
    added = client.post(
        f"/api/v1/admin/groups/{group_id}/members",
        headers=bearer(teacher_tokens),
        json={"user_ids": ["student-a"]},
    )
    assert added.status_code == 200, added.text
    reset_url = f"/api/v1/admin/groups/{group_id}/members/student-a/password-reset"
    refused = client.post(reset_url, headers=bearer(teacher_tokens))
    assert refused.status_code == 403
    assert refused.json()["detail"]["code"] == "STUDENT_NOT_OWNED"
    # Вход студента прежним паролем по-прежнему работает (сеансы не завершены).
    assert auth_login(client, "student-a@example.edu").status_code == 200

    # Тот же e-mail нельзя «освободить» созданием нового студента в своей группе.
    taken = client.post(
        f"/api/v1/admin/groups/{group_id}/students",
        headers=bearer(teacher_tokens),
        json={"email": "student-a@example.edu", "full_name": "Чужой Студент"},
    )
    assert taken.status_code == 409 and taken.json()["detail"]["code"] == "USER_EXISTS"
    # Исключение из группы не удаляет и не архивирует чужую учётную запись.
    removed = client.delete(
        f"/api/v1/admin/groups/{group_id}/members/student-a", headers=bearer(teacher_tokens)
    )
    assert removed.status_code == 204
    found = client.get("/api/v1/admin/users?q=student-a@", headers=bearer(admin_tokens)).json()
    assert found["total"] == 1 and found["items"][0]["status"] == "ACTIVE"
    assert auth_login(client, "student-a@example.edu").status_code == 200

    # Администратор (groups.manage) выдаёт новый пароль любому студенту.
    client.post(
        f"/api/v1/admin/groups/{group_id}/members",
        headers=bearer(admin_tokens),
        json={"user_ids": ["student-a"]},
    )
    assert client.post(reset_url, headers=bearer(admin_tokens)).status_code == 200


def auth_login(  # noqa: ANN201
    client: TestClient, email: str, password: str = PASSWORD, slug: str = "university-a"
):
    return client.post(
        "/api/v1/auth/login",
        json={"organization_slug": slug, "email": email, "password": password},
    )


# --- Ключ ответов — только когда экзамен закончился для всех --------------------------------


def test_review_withholds_the_answer_key_while_attempts_remain(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    bank_id = make_bank(client, teacher_tokens)
    choice = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")
    exam = make_exam(
        client,
        teacher_tokens,
        [choice["id"]],
        title="Two attempts",
        results_visibility="IMMEDIATE",
        max_attempts=2,
    )
    session_id = run_attempt(
        client, teacher_tokens, student_tokens, exam["id"], "student-a", {choice["id"]: False}
    )
    review = client.get(f"/api/v1/me/sessions/{session_id}/review", headers=bearer(student_tokens))
    assert review.status_code == 200, review.text
    [item] = review.json()["items"]
    assert item["correct_answer"] is None
    # Отметка «неверно» в вопросе «верно/неверно» — это и есть ответ: виден только общий балл.
    assert item["is_correct"] is None and item["awarded_points"] is None
    assert review.json()["result"]["score_possible"] is not None


# --- Лимит входа: Unicode-варианты — один счётчик; чужие ошибки не блокируют владельца -------


def test_login_limit_counts_unicode_variants_of_one_account_together(
    client: TestClient, rate_limiter: MemoryRateLimiter
) -> None:
    variants = ["university-a", "UNIVERSITY-A", "univérsity-a", "university­-a", "ünivërsity-a"]
    for index in range(10):
        slug = variants[index % len(variants)]
        email = "Student-A@example.edu" if index % 2 else "student-a@example.edu"
        assert auth_login(client, email, "wrong-password", slug).status_code == 401
    blocked = auth_login(client, "student-a@example.edu")
    assert blocked.status_code == 429


def test_failed_logins_from_another_address_do_not_lock_the_owner_out(
    client: TestClient, rate_limiter: MemoryRateLimiter, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        auth_api, "client_ip", lambda request: request.headers.get("x-test-ip", "unknown")
    )

    def attempt(ip: str, password: str):  # noqa: ANN202
        return client.post(
            "/api/v1/auth/login",
            headers={"x-test-ip": ip},
            json={
                "organization_slug": "university-a",
                "email": "student-a@example.edu",
                "password": password,
            },
        )

    for _ in range(10):
        assert attempt("198.51.100.7", "wrong-password").status_code == 401
    # Однокурсник с другого адреса не заблокировал владельца...
    assert attempt("203.0.113.20", PASSWORD).status_code == 200
    # ...а с его собственного адреса перебор остановлен.
    assert attempt("198.51.100.7", PASSWORD).status_code == 429
    # Распределённый перебор ограничен лимитом учётной записи со всех адресов.
    for index in range(20):
        attempt(f"192.0.2.{index}", "wrong-password")
    assert attempt("203.0.113.21", PASSWORD).status_code == 429


# --- LMS ----------------------------------------------------------------------------------


def test_lms_timestamp_must_be_ascii_digits(client: TestClient) -> None:
    response = client.get(
        "/api/v1/integrations/lms/ping",
        headers={
            "X-LMS-Client": "any",
            "X-LMS-Timestamp": "²".encode("latin-1"),
            "X-LMS-Nonce": "nonce-0001",
            "X-LMS-Signature": "00",
        },
    )
    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "LMS_SIGNATURE_INVALID"


def set_user(session_factory: async_sessionmaker[AsyncSession], user_id: str, **values) -> None:  # noqa: ANN003
    run_db(session_factory, update(User).where(User.id == user_id).values(**values))


def test_lms_launch_does_not_bypass_two_factor_authentication(
    client: TestClient,
    lms: str,  # noqa: F811
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    assert put_exam(client).status_code == 200
    path = "/api/v1/integrations/lms/launches"
    set_user(session_factory, "student-a", mfa_enabled_at=utc_now())
    existing = launch_payload(
        user={"external_id": "s1", "email": "student-a@example.edu", "full_name": "S A"}
    )
    conflict = signed(client, "POST", path, existing)
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["code"] == "LMS_USER_CONFLICT"

    # MFA, включённая уже после выдачи ссылки, тоже закрывает вход по ней.
    launch = signed(client, "POST", path, launch_payload())
    assert launch.status_code == 201, launch.text
    set_user(session_factory, launch.json()["user_id"], mfa_enabled_at=utc_now())
    token = launch.json()["launch_url"].split("#lms_launch=")[1]
    redeemed = client.post("/api/v1/auth/lms/launch", json={"token": token})
    assert redeemed.status_code == 401
    assert redeemed.json()["detail"]["code"] == "LMS_LAUNCH_INVALID"


def test_lms_link_by_email_keeps_the_university_name(
    client: TestClient,
    lms: str,  # noqa: F811
    admin_tokens: dict[str, str],
) -> None:
    assert put_exam(client).status_code == 200
    before = client.get("/api/v1/admin/users?q=student-a@", headers=bearer(admin_tokens)).json()
    existing = launch_payload(
        user={"external_id": "s1", "email": "student-a@example.edu", "full_name": "Другое Имя"}
    )
    assert signed(client, "POST", "/api/v1/integrations/lms/launches", existing).status_code == 201
    after = client.get("/api/v1/admin/users?q=student-a@", headers=bearer(admin_tokens)).json()
    assert after["items"][0]["full_name"] == before["items"][0]["full_name"]


# --- SSRF: сети платформы запрещены всегда; соединение — на проверенный адрес ---------------


def test_platform_networks_are_blocked_even_when_private_networks_are_allowed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = get_settings()
    monkeypatch.setattr(settings, "integration_allow_private_networks", True)
    monkeypatch.setattr(settings, "integration_blocked_networks", "172.28.1.0/24, 172.28.0.0/24")
    assert classify_ip_address(ipaddress.ip_address("172.28.1.5")) == "blocked"
    assert classify_ip_address(ipaddress.ip_address("::ffff:172.28.0.10")) == "blocked"
    assert classify_ip_address(ipaddress.ip_address("10.20.0.5")) == "private"


def test_outbound_connection_is_pinned_to_the_vetted_address() -> None:
    target, host, extensions = pinned_target(
        "https://lms.example.edu:8443/hook?x=1", ipaddress.ip_address("203.0.113.9")
    )
    assert target == "https://203.0.113.9:8443/hook?x=1"
    assert host == {"Host": "lms.example.edu:8443"}
    assert extensions == {"sni_hostname": "lms.example.edu"}
    v6, _, _ = pinned_target("https://lms.example.edu/x", ipaddress.ip_address("2001:db8::1"))
    assert v6 == "https://[2001:db8::1]/x"
    # IP-литерал не меняется.
    assert pinned_target("https://10.10.10.10/x", ipaddress.ip_address("10.10.10.10")) == (
        "https://10.10.10.10/x",
        {},
        {},
    )


# --- Переоткрытие попытки, завершённой проктором -------------------------------------------


def test_teacher_cannot_reopen_an_attempt_terminated_by_a_proctor(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    admin_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    run_db(
        session_factory,
        update(ExamSession)
        .where(ExamSession.id == session_id)
        .values(
            status=SessionStatus.TERMINATED,
            submitted_at=utc_now(),
            terminated_by="proctor-a",
            termination_reason="Подсказки по телефону",
        ),
    )
    body = {"reason": "Студент просит продолжить попытку.", "minutes": 30}
    url = f"/api/v1/sessions/{session_id}/reopen"
    refused = client.post(url, headers=bearer(teacher_tokens), json=body)
    assert refused.status_code == 403
    assert refused.json()["detail"]["code"] == "REOPEN_FORBIDDEN"
    allowed = client.post(url, headers=bearer(admin_tokens), json=body)
    assert allowed.status_code == 200, allowed.text


# --- Квота записей одной попытки ----------------------------------------------------------


def test_evidence_storage_quota_per_attempt(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(get_settings(), "evidence_session_max_items", 1)
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    events = post_events(client, student_tokens, session_id, ai_event(1, "PHONE_DETECTED"))
    assert events.status_code == 200, events.text

    def clip(key: str):  # noqa: ANN202
        return create_clip(client, student_tokens, session_id, key=key, triggers=["1"])

    first = clip("quota-0001")
    assert first.status_code == 201, first.text
    # Повтор того же клипа (идемпотентность) квоту не расходует.
    assert clip("quota-0001").status_code == 200
    over = clip("quota-0002")
    assert over.status_code == 413
    assert over.json()["detail"]["code"] == "EVIDENCE_QUOTA_EXCEEDED"


# --- Журнал аудита не раскрывает ключ ответов тем, кому он не положен -----------------------


def test_audit_log_hides_answer_keys_from_proctors(
    client: TestClient,
    proctor_tokens: dict[str, str],
    admin_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    async def write() -> None:
        async with session_factory() as db:
            db.add(
                AuditLog(
                    organization_id="org-a",
                    actor_id="teacher-a",
                    action="question.updated",
                    object_type="question",
                    object_id="q-secret",
                    old_values={"correct_answer": {"option_ids": ["a"]}},
                    new_values={"correct_answer": {"option_ids": ["b"]}, "points": 1.0},
                    created_at=utc_now() - timedelta(seconds=1),
                )
            )
            await db.commit()

    asyncio.run(write())
    url = "/api/v1/admin/audit-logs?object_id=q-secret"
    [proctor_view] = client.get(url, headers=bearer(proctor_tokens)).json()
    assert proctor_view["new_values"] == {"correct_answer": "***", "points": 1.0}
    assert proctor_view["old_values"] == {"correct_answer": "***"}
    [admin_view] = client.get(url, headers=bearer(admin_tokens)).json()
    assert admin_view["new_values"]["correct_answer"] == {"option_ids": ["b"]}
