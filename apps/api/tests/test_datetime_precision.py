"""Точность времени в БД: UTCDateTime = DateTime(timezone=True) → на MySQL DATETIME(0).

MySQL не хранит доли секунды и ОКРУГЛЯЕТ (не отбрасывает) их при записи: .654321 → +1 с.
Тесты проверяют последствия (a) повтор пачки событий, (b) порядок в пределах секунды,
(c) сравнения сроков. На SQLite доли секунды сохраняются, поэтому xfail — только на MySQL;
strict=True переведёт тест в FAILED, когда колонки станут DATETIME(6), — маркер нужно снять.
"""

import asyncio
from datetime import UTC, datetime, timedelta

import jwt
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

import app.session_lifecycle_api as session_lifecycle_api
from app.models import AuditLog, RefreshToken
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, iso, start_session


def running_session(client: TestClient, teacher_tokens, student_tokens) -> str:  # noqa: ANN001
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    return start_session(client, student_tokens, assignment_id)["session_id"]


def whole_second_before_now(seconds: int = 3) -> datetime:
    return utc_now().replace(microsecond=0) - timedelta(seconds=seconds)


def test_utc_datetime_roundtrip_keeps_microseconds(
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Базовый факт: значение с долями секунды возвращается из БД без изменений.

    Сейчас на MySQL .654321 превращается в следующую целую секунду (округление вверх):
    сохранённое время оказывается ПОЗЖЕ фактического.
    """
    written = whole_second_before_now().replace(microsecond=654321)

    async def roundtrip() -> datetime:
        async with session_factory() as db:
            db.add(
                AuditLog(
                    id="precision-probe",
                    organization_id="org-a",
                    action="test.precision",
                    object_type="probe",
                    created_at=written,
                )
            )
            await db.commit()
        async with session_factory() as db:
            return await db.scalar(
                select(AuditLog.created_at).where(AuditLog.id == "precision-probe")
            )

    assert asyncio.run(roundtrip()) == written


@pytest.mark.parametrize(
    "microsecond",
    [
        pytest.param(0, id="whole-second"),
        pytest.param(654_321, id="fractional-rounds-up"),
        pytest.param(250_000, id="fractional-rounds-down"),
    ],
)
def test_a_identical_event_batch_replay_is_idempotent(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    microsecond: int,
) -> None:
    """(a) proctoring_api.py:148 сравнивает сохранённый started_at с входящим.

    Повтор той же пачки после потери ответа (штатный сценарий outbox'а) обязан вернуть
    200/accepted=0. На MySQL сохранённое значение округлено → ложный 409
    EVENT_SEQUENCE_CONFLICT, клиент перенумеровывает очередь и дублирует события.
    """
    session_id = running_session(client, teacher_tokens, student_tokens)
    started_at = whole_second_before_now().replace(microsecond=microsecond)
    batch = {
        "events": [
            {
                "sequence_number": 1,
                "event_type": "TAB_HIDDEN",
                "source": "browser",
                "started_at": iso(started_at),
                "payload": {},
            }
        ]
    }
    first = client.post(
        f"/api/v1/sessions/{session_id}/events", headers=bearer(student_tokens), json=batch
    )
    assert first.status_code == 200, first.text
    replay = client.post(
        f"/api/v1/sessions/{session_id}/events", headers=bearer(student_tokens), json=batch
    )
    assert replay.status_code == 200, replay.text
    assert replay.json()["accepted"] == 0
    assert replay.json()["event_ids"] == first.json()["event_ids"]


def test_b_events_within_one_second_keep_their_order(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    """(b) Шкала инцидента (ORDER BY started_at) теряет порядок событий внутри секунды.

    События в 300 мс друг от друга на MySQL сохраняются с одинаковым started_at: порядок
    при равенстве не определён, а ответ API показывает одинаковое время (ТЗ §29 п.3:
    «события имеют правильные timestamps»).
    """
    session_id = running_session(client, teacher_tokens, student_tokens)
    base = whole_second_before_now()
    early, late = base.replace(microsecond=100_000), base.replace(microsecond=400_000)
    response = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={
            "events": [
                # Порядок номеров намеренно обратен хронологии.
                {
                    "sequence_number": 1,
                    "event_type": "TAB_HIDDEN",
                    "source": "browser",
                    "started_at": iso(late),
                    "payload": {},
                },
                {
                    "sequence_number": 2,
                    "event_type": "WINDOW_BLUR",
                    "source": "browser",
                    "started_at": iso(early),
                    "payload": {},
                },
            ]
        },
    )
    assert response.status_code == 200, response.text
    incidents = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()
    timeline = [(e["event_type"], e["started_at"]) for e in incidents[0]["events"]]
    assert timeline == [("WINDOW_BLUR", iso(early)), ("TAB_HIDDEN", iso(late))]


def test_b_audit_log_order_within_one_second(
    client: TestClient,
    admin_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """(b) /admin/audit-logs: ORDER BY created_at DESC, id DESC.

    На MySQL две записи одной секунды равны по created_at и упорядочиваются по случайному
    UUID — журнал аудита показывает действия не в том порядке, в котором они произошли.
    """
    base = whole_second_before_now(seconds=1)

    async def insert() -> None:
        async with session_factory() as db:
            db.add_all(
                [
                    AuditLog(
                        id="ffffffff-first",
                        organization_id="org-a",
                        action="test.first",
                        object_type="probe",
                        created_at=base.replace(microsecond=100_000),
                    ),
                    AuditLog(
                        id="00000000-second",
                        organization_id="org-a",
                        action="test.second",
                        object_type="probe",
                        created_at=base.replace(microsecond=300_000),
                    ),
                ]
            )
            await db.commit()

    asyncio.run(insert())
    logs = client.get("/api/v1/admin/audit-logs?limit=200", headers=bearer(admin_tokens)).json()
    probes = [item["action"] for item in logs if item["action"].startswith("test.")]
    assert probes == ["test.second", "test.first"]


def test_c_announced_deadline_equals_enforced_deadline(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """(c) /start возвращает server_deadline из памяти, дальше API отдаёт значение из БД.

    С долей .6 с MySQL округляет дедлайн вверх: объявленный клиенту дедлайн и тот, что
    сервер применяет (deadline_passed, worker), расходятся до 0,5 с; test_exam_core.py:53
    ловит это же расхождение.
    """
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    fixed_now = utc_now().replace(microsecond=600_000)
    # /start живёт в session_lifecycle_api: подменяем его «сейчас».
    monkeypatch.setattr(session_lifecycle_api, "utc_now", lambda: fixed_now)
    started = start_session(client, student_tokens, assignment_id)
    monkeypatch.undo()
    detail = client.get(f"/api/v1/sessions/{started['session_id']}", headers=bearer(student_tokens))
    assert detail.json()["server_deadline"] == started["server_deadline"]


def test_c_refresh_expiry_is_never_earlier_than_jwt_exp(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """(c) Опровержение для refresh-токенов: округление безопасно.

    PyJWT пишет exp как floor(t), БД хранит round(t) ≥ floor(t): строка в БД никогда не
    «истекает» раньше подписи, а decode_token отсекает истёкший JWT до сравнения с БД.
    """
    response = client.post(
        "/api/v1/auth/login",
        json={
            "organization_slug": "university-a",
            "email": "student-a@example.edu",
            "password": "correct-horse-battery",
        },
    )
    assert response.status_code == 200
    token = client.cookies.get("proctoring_refresh")
    claims = jwt.decode(token, options={"verify_signature": False})
    jwt_exp = datetime.fromtimestamp(claims["exp"], UTC)

    async def stored_expiry() -> datetime:
        async with session_factory() as db:
            return await db.scalar(
                select(RefreshToken.expires_at).where(RefreshToken.id == claims["jti"])
            )

    expires_at = asyncio.run(stored_expiry())
    # Нижняя граница — суть проверки; верхняя: round(t) может дать ровно floor(t) + 1 с.
    assert jwt_exp <= expires_at <= jwt_exp + timedelta(seconds=1)
    rotated = client.post("/api/v1/auth/refresh", json={"refresh_token": token})
    assert rotated.status_code == 200
