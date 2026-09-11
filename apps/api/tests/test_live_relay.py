"""Live-наблюдение (ТЗ §6, §9; ADR-021): сервер проверяет роли и политику и ничего не пропускает сверх нужного."""

from __future__ import annotations

import pytest
from sqlalchemy import select
from test_proctoring import _start_session  # tests/ в sys.path (rootdir, без __init__.py)

from app.api.deps import build_current_user, load_user
from app.core.db import get_session_factory
from app.core.states import SessionStatus
from app.models import AuditLog, ExamSession, User
from app.ws import live as live_mod
from app.ws.live import LiveRelay

VIEWER = "viewer-0123456789"


class _Capture:
    def __init__(self) -> None:
        self.published: list[dict] = []
        self.sent: list[dict] = []


@pytest.fixture
def capture(monkeypatch) -> _Capture:
    cap = _Capture()

    async def publish(channel, message):  # noqa: ANN001, ARG001
        cap.published.append(message)

    async def send(ws, message):  # noqa: ANN001, ARG001
        cap.sent.append(message)

    monkeypatch.setattr(live_mod.hub, "publish", publish)
    monkeypatch.setattr(live_mod.hub, "send", send)
    return cap


async def _current(email: str):
    async with get_session_factory()() as db:
        uid = (await db.execute(select(User.id).where(User.email == email))).scalar_one()
        return build_current_user(await load_user(db, uid), mfa_passed=False)


async def _consent(client, headers, session_id: str, scopes: list[str]) -> None:
    """Повторное согласие с нужными пунктами (в _start_session согласие дано без live_view)."""
    async with get_session_factory()() as db:
        from app.models import ConsentRecord

        s = (await db.execute(select(ExamSession).where(ExamSession.id == session_id))).scalar_one()
        db.add(ConsentRecord(organization_id=s.organization_id, user_id=s.user_id, session_id=s.id, notice_version="2026-09", scopes=scopes, accepted=True))
        await db.commit()


async def _set(session_id: str, *, privacy: dict | None = None, status: SessionStatus | None = None) -> None:
    async with get_session_factory()() as db:
        s = (await db.execute(select(ExamSession).where(ExamSession.id == session_id))).scalar_one()
        if privacy is not None:
            s.policy_snapshot = {**(s.policy_snapshot or {}), "privacy": privacy}
        if status is not None:
            s.status = status
        db.add(s)
        await db.commit()


@pytest.mark.asyncio
async def test_live_request_checks_roles_policy_and_audits(client, student_headers, teacher_headers, capture):
    exam_id, sid, _ = await _start_session(client, student_headers, teacher_headers, student_email="student@example.edu", title="Live relay")
    proctor = await _current("proctor@example.edu")
    student = await _current("student@example.edu")
    observer = LiveRelay(session_id=sid, exam_id=exam_id, user=proctor, is_owner=False)
    owner = LiveRelay(session_id=sid, exam_id=exam_id, user=student, is_owner=True)
    await _set(sid, privacy={"live_video_allowed": True, "screen_monitoring": True})

    # без отдельного согласия на live-наблюдение трансляция не начинается (ТЗ §3: без скрытого наблюдения)
    before = len(capture.published)
    await observer.handle(None, "live.request", {"viewer_id": "viewer-noconsent-01", "camera": True})
    assert len(capture.published) == before and capture.sent[-1]["data"]["reason"] == "no_consent"
    await _consent(client, student_headers, sid, ["camera", "mic", "live_view"])

    # проктор запрашивает камеру и экран — сервер ставит роль и имя наблюдателя, пишет аудит
    assert await observer.handle(None, "live.request", {"viewer_id": VIEWER, "camera": True, "screen": True})
    msg = capture.published[-1]
    assert msg["type"] == "live.request"
    assert msg["data"]["from_role"] == "observer" and msg["data"]["screen"] is True and msg["data"]["viewer_name"] == proctor.full_name
    async with get_session_factory()() as db:
        audit = (await db.execute(select(AuditLog).where(AuditLog.action == "proctor.live_view", AuditLog.object_id == sid))).scalars().all()
    assert len(audit) == 1 and audit[0].actor_id == proctor.id

    # студент не может инициировать наблюдение, проктор не может слать offer от имени студента
    before = len(capture.published)
    await owner.handle(None, "live.request", {"viewer_id": VIEWER})
    await observer.handle(None, "live.offer", {"viewer_id": VIEWER, "sdp": "v=0"})
    assert len(capture.published) == before
    assert [m["data"]["code"] for m in capture.sent[-2:]] == ["forbidden", "forbidden"]

    # студент отвечает offer — роль ставит сервер, лишние поля отбрасываются
    await owner.handle(None, "live.offer", {"viewer_id": VIEWER, "sdp": "v=0\r\n", "streams": {"camera": "cam-1", "evil": "x"}, "from_role": "observer"})
    offer = capture.published[-1]["data"]
    assert offer["from_role"] == "owner" and offer["streams"] == {"camera": "cam-1"} and "evil" not in offer

    # мусор и перегруз не ретранслируются
    before = len(capture.published)
    await observer.handle(None, "live.request", {"viewer_id": "x"})
    await owner.handle(None, "live.frame", {"viewer_id": VIEWER, "kind": "camera", "jpeg": "A" * 400_000})
    await owner.handle(None, "live.frame", {"viewer_id": VIEWER, "kind": "microphone", "jpeg": "AAAA"})
    assert len(capture.published) == before
    assert all(m["data"]["code"] == "invalid_message" for m in capture.sent[-3:])

    # закрытие сокета проктора останавливает его просмотры у студента
    await observer.close()
    stop = capture.published[-1]
    assert stop["type"] == "live.stop" and stop["data"] == {"viewer_id": VIEWER, "from_role": "server"}


@pytest.mark.asyncio
async def test_live_respects_policy_and_session_status(client, student2_headers, teacher_headers, capture):
    exam_id, sid, _ = await _start_session(client, student2_headers, teacher_headers, student_email="student2@example.edu", title="Live policy")
    proctor = await _current("proctor@example.edu")
    observer = LiveRelay(session_id=sid, exam_id=exam_id, user=proctor, is_owner=False)
    await _consent(client, student2_headers, sid, ["camera", "live_view"])

    # экран без screen monitoring — камера показывается, экран нет
    await _set(sid, privacy={"live_video_allowed": True, "screen_monitoring": False})
    await observer.handle(None, "live.request", {"viewer_id": VIEWER, "camera": True, "screen": True})
    data = capture.published[-1]["data"]
    assert data["camera"] is True and data["screen"] is False and data["screen_denied"] == "screen_monitoring_disabled"

    # live-видео запрещено политикой — отказ, студенту ничего не уходит
    before = len(capture.published)
    await _set(sid, privacy={"live_video_allowed": False, "screen_monitoring": True})
    await observer.handle(None, "live.request", {"viewer_id": "viewer-second-0001"})
    assert len(capture.published) == before
    assert capture.sent[-1]["type"] == "live.denied" and capture.sent[-1]["data"]["reason"] == "live_video_disabled"

    # после завершения экзамена наблюдать нечего
    await _set(sid, privacy={"live_video_allowed": True}, status=SessionStatus.COMPLETED)
    await observer.handle(None, "live.request", {"viewer_id": "viewer-third-00001"})
    assert capture.sent[-1]["data"]["reason"] == "session_not_active"


@pytest.mark.asyncio
async def test_webrtc_config_requires_auth(client, student_headers):
    assert (await client.get("/api/v1/webrtc/config")).status_code == 401
    r = await client.get("/api/v1/webrtc/config", headers=student_headers)
    assert r.status_code == 200 and r.json() == {"ice_servers": []}
