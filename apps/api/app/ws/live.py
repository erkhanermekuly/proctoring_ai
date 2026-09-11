"""Live-наблюдение проктора (ТЗ §6, §9; ADR-021).

ТЗ §6 разрешает WebRTC «только для live-просмотра при необходимости», §9 — live-видео «только в режимах,
где это разрешено» и экран «только при включённом screen monitoring», §3 исключает постоянную передачу
полного видеопотока и скрытое наблюдение. Поэтому:

* видео идёт напрямую браузер студента → браузер проктора (WebRTC P2P), сервер только ретранслирует
  сигнальные сообщения по сокету сессии и ничего не записывает;
* трансляция включается по запросу проктора и живёт, пока открыто окно просмотра;
* сервер сам проверяет роль отправителя и политику сессии — клиенту не доверяем (ТЗ §4, §22);
* студент заранее соглашается на live-наблюдение отдельным пунктом (scope `live_view`) и во время
  трансляции видит, кто и что сейчас смотрит; без этого пункта трансляция не начинается;
* запасной канал — редкие JPEG-кадры через этот же сокет (ТЗ §9 «screen stream/frames»), если P2P
  не установился за разумное время; кадры тоже не сохраняются;
* каждое начало просмотра пишется в аудит.
"""

from __future__ import annotations

import re
from typing import Any

from sqlalchemy import select

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.config import settings
from ..core.db import get_session_factory
from ..core.rbac import Perm
from ..core.states import SessionStatus
from ..models.admin import ConsentRecord
from ..models.exam import ExamSession
from .hub import channel_session, envelope, hub

# кто что имеет право отправлять: сервер ставит from_role сам, по роли соединения
FROM_OBSERVER = {"live.request", "live.answer", "live.ice", "live.stop"}
FROM_OWNER = {"live.offer", "live.ice", "live.frame", "live.denied"}
LIVE_TYPES = FROM_OBSERVER | FROM_OWNER

# камера студента есть с шага идентификации и до конца экзамена
LIVE_STATUSES = {SessionStatus.IDENTITY_CHECK, SessionStatus.READY, SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE}
MAX_SDP = 64_000
MAX_CANDIDATE = 2_000
VIEWER_ID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


def live_policy(session: ExamSession) -> dict[str, bool]:
    """Разрешения из snapshot политики сессии; умолчание — как в консоли проктора (Manual/Hybrid — да)."""
    privacy = (session.policy_snapshot or {}).get("privacy") or {}
    human_modes = session.proctoring_mode.value in ("MANUAL", "HYBRID")
    return {
        "camera": bool(privacy.get("live_video_allowed", human_modes)),
        "screen": bool(privacy.get("screen_monitoring", human_modes)),
    }


def _sanitize(mtype: str, data: dict[str, Any]) -> dict[str, Any] | None:
    """Пропускаем только ожидаемые поля и ограничиваем размеры — сокет не должен стать трубой для чего угодно."""
    viewer_id = str(data.get("viewer_id") or "")
    if not VIEWER_ID.match(viewer_id):
        return None
    out: dict[str, Any] = {"viewer_id": viewer_id}
    if mtype in ("live.offer", "live.answer"):
        sdp = data.get("sdp")
        if not isinstance(sdp, str) or not sdp or len(sdp) > MAX_SDP:
            return None
        out["sdp"] = sdp
        if mtype == "live.offer" and isinstance(data.get("streams"), dict):
            out["streams"] = {k: str(v)[:128] for k, v in data["streams"].items() if k in ("camera", "screen") and v}
    elif mtype == "live.ice":
        cand = data.get("candidate")
        if cand is not None and (not isinstance(cand, dict) or len(str(cand)) > MAX_CANDIDATE):
            return None
        out["candidate"] = cand
    elif mtype == "live.frame":
        kind, jpeg = data.get("kind"), data.get("jpeg")
        if kind not in ("camera", "screen") or not isinstance(jpeg, str) or not jpeg or len(jpeg) > settings.live_frame_max_bytes:
            return None
        out.update(kind=kind, jpeg=jpeg)
    elif mtype == "live.request":
        out.update(camera=bool(data.get("camera", True)), screen=bool(data.get("screen", False)), mode="frames" if data.get("mode") == "frames" else "webrtc")
    elif mtype == "live.denied":
        out["reason"] = str(data.get("reason") or "denied")[:64]
    return out


async def has_live_consent(db: Any, session_id: str) -> bool:
    rows = (await db.execute(select(ConsentRecord.scopes).where(ConsentRecord.session_id == session_id, ConsentRecord.accepted.is_(True)))).scalars().all()
    return any(isinstance(scopes, list) and "live_view" in scopes for scopes in rows)


class LiveRelay:
    """Состояние live-сообщений одного соединения сокета сессии."""

    def __init__(self, *, session_id: str, exam_id: str, user: CurrentUser, is_owner: bool) -> None:
        self.session_id = session_id
        self.exam_id = exam_id
        self.user = user
        self.is_owner = is_owner
        # просмотры, начатые через это соединение: при закрытии вкладки проктора студент должен об этом узнать
        self.viewers: set[str] = set()
        self._audited: set[str] = set()

    async def _deny(self, ws: Any, viewer_id: str, reason: str) -> None:
        await hub.send(ws, envelope("live.denied", {"viewer_id": viewer_id, "reason": reason, "from_role": "server"}, session_id=self.session_id, exam_id=self.exam_id))

    async def handle(self, ws: Any, mtype: str, data: dict[str, Any]) -> bool:
        """True — сообщение live-типа обработано (или отклонено); False — не наше."""
        if mtype not in LIVE_TYPES:
            return False
        role = "owner" if self.is_owner else "observer"
        allowed = FROM_OWNER if self.is_owner else FROM_OBSERVER
        if mtype not in allowed or (not self.is_owner and not self.user.has(Perm.PROCTOR_LIVE)):
            await hub.send(ws, envelope("error", {"code": "forbidden", "message": mtype}, session_id=self.session_id, exam_id=self.exam_id))
            return True
        clean = _sanitize(mtype, data if isinstance(data, dict) else {})
        if clean is None:
            await hub.send(ws, envelope("error", {"code": "invalid_message", "message": mtype}, session_id=self.session_id, exam_id=self.exam_id))
            return True

        if mtype == "live.request":
            async with get_session_factory()() as db:
                session = (await db.execute(select(ExamSession).where(ExamSession.id == self.session_id))).scalar_one_or_none()
                if session is None or session.status not in LIVE_STATUSES:
                    await self._deny(ws, clean["viewer_id"], "session_not_active")
                    return True
                policy = live_policy(session)
                if not policy["camera"]:
                    await self._deny(ws, clean["viewer_id"], "live_video_disabled")
                    return True
                # согласие на live-наблюдение — отдельный пункт; сессии, начатые до его появления,
                # соглашались с текстом без трансляции — показывать их вопреки согласию нельзя
                if not await has_live_consent(db, self.session_id):
                    await self._deny(ws, clean["viewer_id"], "no_consent")
                    return True
                # экран — только при включённом screen monitoring; камеру при этом всё равно показываем
                if clean["screen"] and not policy["screen"]:
                    clean["screen"] = False
                    clean["screen_denied"] = "screen_monitoring_disabled"
                clean["viewer_name"] = self.user.full_name
                if clean["viewer_id"] not in self._audited:
                    await write_audit(
                        db, action="proctor.live_view", object_type="exam_session", object_id=self.session_id, actor_id=self.user.id, actor_role=self.user.primary_role,
                        organization_id=session.organization_id, new_values={"viewer_id": clean["viewer_id"], "camera": clean["camera"], "screen": clean["screen"], "mode": clean["mode"]}, ip=self.user.ip,
                    )
                    await db.commit()
                    self._audited.add(clean["viewer_id"])
            self.viewers.add(clean["viewer_id"])
        elif mtype == "live.stop":
            self.viewers.discard(clean["viewer_id"])

        clean["from_role"] = role
        await hub.publish(channel_session(self.session_id), envelope(mtype, clean, session_id=self.session_id, exam_id=self.exam_id))
        return True

    async def close(self) -> None:
        """Сокет проктора закрылся — останавливаем его просмотры, чтобы у студента не висел индикатор и поток."""
        for viewer_id in list(self.viewers):
            await hub.publish(channel_session(self.session_id), envelope("live.stop", {"viewer_id": viewer_id, "from_role": "server"}, session_id=self.session_id, exam_id=self.exam_id))
        self.viewers.clear()
