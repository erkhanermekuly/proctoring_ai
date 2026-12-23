"""Интеграция с LMS: подпись запросов, тест → экзамен (версии), ссылка запуска,
итог попытки в outbox и его доставка."""

import asyncio
import json
import secrets
import time
from datetime import timedelta
from typing import Any

import httpx
import pytest
from sqlalchemy import select, update

from app.integration_secrets import encrypt_secret
from app.lms_models import LmsClient, LmsDeliveryStatus, LmsLaunch, LmsResultEvent
from app.lms_service import process_results, reset_local_nonces, set_delivery_transport, sign
from app.models import Exam, ExamStatus
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers_accounts import STRONG_PASSWORD
from tests.helpers_delivery import autosave, detail, open_session, start

SECRET = "lms-test-secret-0123456789abcdef"  # noqa: S105 - test fixture
KEY = "lms_test_key"
ORIGIN = "https://mooc.example.edu"
# IP вместо имени: SSRF-проверка не резолвит DNS (в тестах сети нет).
CALLBACK = "https://10.10.10.10/api/integrations/proctoring/events"


@pytest.fixture
def lms(session_factory) -> str:  # noqa: ANN001
    reset_local_nonces()

    async def run() -> None:
        async with session_factory() as db:
            db.add(
                LmsClient(
                    id="lms-1",
                    organization_id="org-a",
                    name="MOOC",
                    client_key=KEY,
                    secret_encrypted=encrypt_secret(SECRET),
                    callback_url=CALLBACK,
                    return_origins_json=[ORIGIN],
                    service_user_id="teacher-a",
                )
            )
            await db.commit()

    asyncio.run(run())
    yield "lms-1"
    set_delivery_transport(None)


def signed(client, method: str, path: str, payload: Any = None, **override: str):  # noqa: ANN001, ANN201
    body = b"" if payload is None else json.dumps(payload).encode()
    timestamp = override.get("timestamp", str(int(time.time())))
    nonce = override.get("nonce", secrets.token_hex(8))
    secret = override.get("secret", SECRET)
    headers = {
        "X-LMS-Client": override.get("key", KEY),
        "X-LMS-Timestamp": timestamp,
        "X-LMS-Nonce": nonce,
        "X-LMS-Signature": sign(secret, method, path, timestamp, nonce, body),
        "Content-Type": "application/json",
    }
    return client.request(method, path, content=body, headers=headers)


def exam_payload(**override: Any) -> dict[str, Any]:
    return {
        "title": "Итоговый экзамен: Туризм",
        "duration_minutes": 30,
        "requires_identity_check": False,
        "questions": [
            {"prompt": "2 + 2?", "options": ["3", "4", "5"], "correct": [1]},
            {"prompt": "Столица РК?", "options": ["Астана", "Алматы"], "correct": [0]},
        ],
        **override,
    }


def launch_payload(**override: Any) -> dict[str, Any]:
    return {
        "exam_external_id": "quiz-7",
        "user": {
            "external_id": "mooc-user-55",
            "email": "Aigerim@KazUTB.edu.kz",
            "full_name": "Айгерим  Сериккызы",
        },
        "return_url": f"{ORIGIN}/app/courses/3",
        **override,
    }


def put_exam(client, payload: dict[str, Any] | None = None, external_id: str = "quiz-7"):  # noqa: ANN001, ANN201
    return signed(
        client, "PUT", f"/api/v1/integrations/lms/exams/{external_id}", payload or exam_payload()
    )


def exam_status(factory, exam_id: str) -> str:  # noqa: ANN001
    async def run() -> str:
        async with factory() as db:
            return (await db.get(Exam, exam_id)).status

    return asyncio.run(run())


def test_requests_must_be_signed_once_and_fresh(client, lms) -> None:  # noqa: ANN001
    path = "/api/v1/integrations/lms/ping"
    assert client.get(path).status_code == 401
    assert signed(client, "GET", path, secret="wrong-secret-0000000000000000").status_code == 401
    assert signed(client, "GET", path, key="unknown").status_code == 401

    ok = signed(client, "GET", path, nonce="nonce-0001")
    assert ok.status_code == 200, ok.text
    assert ok.json() == {"ok": True, "client": "MOOC", "organization": "university-a"}

    replay = signed(client, "GET", path, nonce="nonce-0001")
    assert replay.status_code == 401
    assert replay.json()["detail"]["code"] == "LMS_REQUEST_REPLAYED"

    stale = signed(client, "GET", path, timestamp=str(int(time.time()) - 3600))
    assert stale.json()["detail"]["code"] == "LMS_TIMESTAMP_INVALID"

    # Подпись покрывает и тело: подмена тела после подписи отвергается.
    body = json.dumps(exam_payload()).encode()
    timestamp, nonce = str(int(time.time())), "nonce-0002"
    headers = {
        "X-LMS-Client": KEY,
        "X-LMS-Timestamp": timestamp,
        "X-LMS-Nonce": nonce,
        "X-LMS-Signature": sign(
            SECRET, "PUT", "/api/v1/integrations/lms/exams/q", timestamp, nonce, body
        ),
        "Content-Type": "application/json",
    }
    tampered = json.dumps(exam_payload(title="Другой")).encode()
    assert (
        client.put(
            "/api/v1/integrations/lms/exams/q", content=tampered, headers=headers
        ).status_code
        == 401
    )


def test_exam_is_published_and_versioned_by_content(client, lms, session_factory) -> None:  # noqa: ANN001
    first = put_exam(client)
    assert first.status_code == 200, first.text
    assert first.json()["version"] == 1 and first.json()["changed"] is True
    assert first.json()["question_count"] == 2
    exam_v1 = first.json()["exam_id"]
    assert exam_status(session_factory, exam_v1) == ExamStatus.PUBLISHED

    same = put_exam(client)
    assert same.json() == {**first.json(), "changed": False}

    changed = put_exam(client, exam_payload(duration_minutes=45))
    assert changed.json()["version"] == 2 and changed.json()["changed"] is True
    # Новая версия опубликована, прежняя без попыток — в архиве (скрыта у студентов).
    assert exam_status(session_factory, changed.json()["exam_id"]) == ExamStatus.PUBLISHED
    assert exam_status(session_factory, exam_v1) == ExamStatus.ARCHIVED


def test_invalid_questions_are_rejected(client, lms) -> None:  # noqa: ANN001
    two_answers = exam_payload(
        questions=[{"prompt": "?", "options": ["a", "b"], "correct": [0, 1]}]
    )
    response = put_exam(client, two_answers)
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "LMS_EXAM_INVALID"
    assert response.json()["detail"]["errors"][0]["index"] == 0

    out_of_range = exam_payload(questions=[{"prompt": "?", "options": ["a", "b"], "correct": [5]}])
    assert put_exam(client, out_of_range).status_code == 422

    multiple = exam_payload(
        questions=[
            {
                "type": "MULTIPLE_CHOICE",
                "prompt": "?",
                "options": ["a", "b", "c"],
                "correct": [2, 0],
            }
        ]
    )
    assert put_exam(client, multiple).status_code == 200


def test_launch_is_for_students_and_allowed_origins_only(client, lms) -> None:  # noqa: ANN001
    assert put_exam(client).status_code == 200
    path = "/api/v1/integrations/lms/launches"

    unknown = signed(client, "POST", path, launch_payload(exam_external_id="nope"))
    assert unknown.json()["detail"]["code"] == "LMS_EXAM_NOT_FOUND"

    foreign = signed(client, "POST", path, launch_payload(return_url="https://evil.example/x"))
    assert foreign.json()["detail"]["code"] == "LMS_RETURN_URL_FORBIDDEN"

    # Ссылка входит без пароля — учётные записи персонала через неё не открываются.
    staff = launch_payload(
        user={"external_id": "t1", "email": "teacher-a@example.edu", "full_name": "T"}
    )
    conflict = signed(client, "POST", path, staff)
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["code"] == "LMS_USER_CONFLICT"

    # Существующий студент связывается по e-mail.
    existing = launch_payload(
        user={"external_id": "s1", "email": "student-a@example.edu", "full_name": "S A"}
    )
    linked = signed(client, "POST", path, existing)
    assert linked.status_code == 201, linked.text
    assert linked.json()["user_id"] == "student-a"


def test_launch_link_works_once_and_expires(client, lms, session_factory) -> None:  # noqa: ANN001
    assert put_exam(client).status_code == 200
    launch = signed(client, "POST", "/api/v1/integrations/lms/launches", launch_payload())
    assert launch.status_code == 201, launch.text
    token = launch.json()["launch_url"].split("#lms_launch=")[1]

    redeemed = client.post("/api/v1/auth/lms/launch", json={"token": token})
    assert redeemed.status_code == 200, redeemed.text
    assert redeemed.json()["assignment_id"] == launch.json()["assignment_id"]
    assert redeemed.json()["return_url"] == f"{ORIGIN}/app/courses/3"
    me = client.get("/api/v1/auth/me", headers=bearer(redeemed.json())).json()
    assert me["email"] == "aigerim@kazutb.edu.kz"
    assert [role["code"] if isinstance(role, dict) else role for role in me["roles"]] == ["STUDENT"]

    again = client.post("/api/v1/auth/lms/launch", json={"token": token})
    assert again.status_code == 401
    assert again.json()["detail"]["code"] == "LMS_LAUNCH_INVALID"

    second = signed(client, "POST", "/api/v1/integrations/lms/launches", launch_payload())
    assert second.json()["user_id"] == launch.json()["user_id"]
    expired_token = second.json()["launch_url"].split("#lms_launch=")[1]

    async def expire() -> None:
        async with session_factory() as db:
            await db.execute(update(LmsLaunch).values(expires_at=utc_now() - timedelta(seconds=1)))
            await db.commit()

    asyncio.run(expire())
    assert client.post("/api/v1/auth/lms/launch", json={"token": expired_token}).status_code == 401


def run_worker(factory) -> int:  # noqa: ANN001
    async def run() -> int:
        async with factory() as db:
            return await process_results(db)

    return asyncio.run(run())


def events(factory) -> list[LmsResultEvent]:  # noqa: ANN001
    async def run() -> list[LmsResultEvent]:
        async with factory() as db:
            return list(await db.scalars(select(LmsResultEvent).order_by(LmsResultEvent.id)))

    return asyncio.run(run())


def test_result_reaches_lms_signed_and_feed(client, lms, session_factory) -> None:  # noqa: ANN001
    assert put_exam(client).status_code == 200
    launch = signed(client, "POST", "/api/v1/integrations/lms/launches", launch_payload())
    token = launch.json()["launch_url"].split("#lms_launch=")[1]
    tokens = client.post("/api/v1/auth/lms/launch", json={"token": token}).json()

    session_id = open_session(client, tokens, launch.json()["assignment_id"])
    start(client, tokens, session_id)
    questions = detail(client, tokens, session_id)["exam"]["questions"]
    by_prompt = {question["prompt"]: question for question in questions}
    right = next(o["id"] for o in by_prompt["2 + 2?"]["options"] if o["text"] == "4")
    wrong = next(o["id"] for o in by_prompt["Столица РК?"]["options"] if o["text"] == "Алматы")
    assert autosave(
        client, tokens, session_id, by_prompt["2 + 2?"]["id"], right, key="lms-0001"
    ).is_success
    assert autosave(
        client, tokens, session_id, by_prompt["Столица РК?"]["id"], wrong, key="lms-0002"
    ).is_success

    received: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        received.append(request)
        return httpx.Response(204)

    set_delivery_transport(httpx.MockTransport(handler))
    # До сдачи событий нет.
    assert run_worker(session_factory) == 0
    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(tokens))
    assert submitted.status_code == 200, submitted.text

    # Итог ушёл в LMS сразу после сдачи (фоновая задача ответа), worker повторно не шлёт.
    assert len(received) == 1
    assert run_worker(session_factory) == 0

    [event] = events(session_factory)
    assert event.status == LmsDeliveryStatus.DELIVERED
    [request] = received
    assert str(request.url) == CALLBACK
    body = request.content
    expected = sign(
        SECRET,
        "POST",
        "/api/integrations/proctoring/events",
        request.headers["x-lms-timestamp"],
        request.headers["x-lms-nonce"],
        body,
    )
    assert request.headers["x-lms-signature"] == expected
    payload = json.loads(body)
    assert payload["type"] == "attempt.finished"
    assert payload["sequence"] == event.id
    assert payload["event_id"] == event.event_id == request.headers["x-lms-event"]
    assert payload["exam"]["external_id"] == "quiz-7" and payload["exam"]["version"] == 1
    assert payload["user"]["external_id"] == "mooc-user-55"
    attempt = payload["attempt"]
    assert attempt["status"] == "COMPLETED" and attempt["grading_status"] == "GRADED"
    assert (attempt["score_earned"], attempt["score_possible"], attempt["percent"]) == (
        1.0,
        2.0,
        50.0,
    )
    assert attempt["terminated_by_proctor"] is False

    feed = signed(client, "GET", "/api/v1/integrations/lms/results?after=0")
    assert feed.status_code == 200, feed.text
    assert [item["event_id"] for item in feed.json()["items"]] == [event.event_id]
    assert feed.json()["next_after"] == event.id
    later = signed(client, "GET", f"/api/v1/integrations/lms/results?after={event.id}")
    assert later.json() == {"items": [], "next_after": event.id}


def test_failed_delivery_is_retried_later(client, lms, session_factory) -> None:  # noqa: ANN001
    assert put_exam(client).status_code == 200
    launch = signed(client, "POST", "/api/v1/integrations/lms/launches", launch_payload())
    token = launch.json()["launch_url"].split("#lms_launch=")[1]
    tokens = client.post("/api/v1/auth/lms/launch", json={"token": token}).json()
    session_id = open_session(client, tokens, launch.json()["assignment_id"])
    start(client, tokens, session_id)
    # LMS недоступна в момент сдачи: немедленная отправка не удалась, итог ждёт повтора
    set_delivery_transport(httpx.MockTransport(lambda request: httpx.Response(503)))
    assert (
        client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(tokens)).status_code
        == 200
    )
    [event] = events(session_factory)
    assert event.status == LmsDeliveryStatus.PENDING
    assert event.attempts == 1 and event.last_error == "HTTP 503"
    assert event.next_attempt_at is not None

    # До срока повтора не отправляется.
    set_delivery_transport(httpx.MockTransport(lambda request: httpx.Response(204)))
    run_worker(session_factory)
    assert events(session_factory)[0].status == LmsDeliveryStatus.PENDING

    async def due_now() -> None:
        async with session_factory() as db:
            # The column keeps whole seconds on MySQL and rounds up: "now" may be in the future.
            due = utc_now() - timedelta(seconds=1)
            await db.execute(update(LmsResultEvent).values(next_attempt_at=due))
            await db.commit()

    asyncio.run(due_now())
    run_worker(session_factory)
    assert events(session_factory)[0].status == LmsDeliveryStatus.DELIVERED


def test_admin_issues_rotates_and_deactivates_api_keys(
    client, admin_tokens, teacher_tokens
) -> None:  # noqa: ANN001
    reset_local_nonces()
    path = "/api/v1/integrations/lms/clients"
    form = {
        "name": "MOOC KazUTB",
        "callback_url": CALLBACK,
        "return_origins": [f"{ORIGIN}/app"],
    }
    assert client.post(path, headers=bearer(teacher_tokens), json=form).status_code == 403

    issued = client.post(path, headers=bearer(admin_tokens), json=form)
    assert issued.status_code == 201, issued.text
    key, secret = issued.json()["client"]["client_key"], issued.json()["secret"]
    assert issued.json()["client"]["return_origins"] == [ORIGIN]
    assert issued.json()["client"]["is_active"] is True
    client_id = issued.json()["client"]["id"]

    listed = client.get(path, headers=bearer(admin_tokens)).json()
    assert [item["client_key"] for item in listed] == [key]
    assert "secret" not in listed[0]

    ping = "/api/v1/integrations/lms/ping"
    assert signed(client, "GET", ping, key=key, secret=secret).status_code == 200

    # Деактивация: верная подпись, но ключ отключён — понятный LMS код, а не «неверная подпись»
    off = client.patch(
        f"{path}/{client_id}", headers=bearer(admin_tokens), json={"is_active": False}
    )
    assert off.status_code == 200 and off.json()["is_active"] is False
    disabled = signed(client, "GET", ping, key=key, secret=secret)
    assert disabled.status_code == 403
    assert disabled.json()["detail"]["code"] == "LMS_CLIENT_DISABLED"
    # Чужая подпись при отключённом ключе — по-прежнему 401
    assert signed(client, "GET", ping, key=key, secret="x" * 32).status_code == 401

    on = client.patch(f"{path}/{client_id}", headers=bearer(admin_tokens), json={"is_active": True})
    assert on.json()["is_active"] is True
    rotated = client.post(f"{path}/{client_id}/rotate-secret", headers=bearer(admin_tokens))
    assert rotated.status_code == 200
    assert signed(client, "GET", ping, key=key, secret=secret).status_code == 401
    assert signed(client, "GET", ping, key=key, secret=rotated.json()["secret"]).status_code == 200


def test_api_key_addresses_are_validated(client, admin_tokens) -> None:  # noqa: ANN001
    path = "/api/v1/integrations/lms/clients"
    bad_callback = {"name": "MOOC", "callback_url": "ftp://mooc.example.edu/x"}
    assert client.post(path, headers=bearer(admin_tokens), json=bad_callback).status_code == 422
    bad_origin = {"name": "MOOC", "return_origins": ["javascript:alert(1)"]}
    assert client.post(path, headers=bearer(admin_tokens), json=bad_origin).status_code == 422
    other = client.patch(f"{path}/missing", headers=bearer(admin_tokens), json={"is_active": False})
    assert other.status_code == 404


def test_service_account_of_the_key_does_not_break_the_user_list(
    client, admin_tokens, teacher_tokens
) -> None:  # noqa: ANN001
    """Адрес служебной записи LMS (.invalid) не проходит проверку ввода, но в списке он есть."""
    issued = client.post(
        "/api/v1/integrations/lms/clients",
        headers=bearer(admin_tokens),
        json={"name": "MOOC", "callback_url": None, "return_origins": []},
    )
    assert issued.status_code == 201, issued.text
    listed = client.get("/api/v1/admin/users", headers=bearer(admin_tokens))
    assert listed.status_code == 200, listed.text
    assert any(item["email"].endswith(".invalid") for item in listed.json()["items"])
    teachers = client.get("/api/v1/admin/users?role=TEACHER", headers=bearer(teacher_tokens))
    assert teachers.status_code == 200
    # Ввод проверяется по-прежнему.
    refused = client.post(
        "/api/v1/admin/users",
        headers=bearer(admin_tokens),
        json={"email": "x@lms.service.invalid", "full_name": "X Y", "password": STRONG_PASSWORD},
    )
    assert refused.status_code == 422
    assert refused.json()["detail"][0]["loc"] == ["body", "email"]
