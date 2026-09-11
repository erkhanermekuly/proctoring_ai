"""Уведомления (ТЗ §17 Notification): email/SMS/internal, шаблоны ru/kk/en, очередь Celery, доставка через adapter layer."""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.config import settings
from ..core.errors import NotFound, ValidationFailed
from ..core.logging import get_logger
from ..core.tasks import send_task
from ..core.time import utcnow
from ..models.admin import IntegrationConnection, Notification
from ..models.auth import GroupMember, User

log = get_logger(__name__)

CHANNELS = ("email", "sms", "internal")
MAX_ATTEMPTS = 5

# {template: {locale: (subject, body)}}; плейсхолдеры {name}, {exam_title}, {starts_at}, {deadline}, {score}, {percent}, {decision}, {incident_type}, {login}, {url}
TEMPLATES: dict[str, dict[str, tuple[str, str]]] = {
    "exam_assigned": {
        "ru": ("Назначен экзамен: {exam_title}", "Здравствуйте, {name}! Вам назначен экзамен «{exam_title}». Окно: {starts_at} — {deadline}. Пройдите system check заранее."),
        "kk": ("Емтихан тағайындалды: {exam_title}", "Сәлеметсіз бе, {name}! Сізге «{exam_title}» емтиханы тағайындалды. Терезе: {starts_at} — {deadline}. Жүйені алдын ала тексеріңіз."),
        "en": ("Exam assigned: {exam_title}", "Hello {name}, you have been assigned the exam “{exam_title}”. Window: {starts_at} — {deadline}. Please run the system check in advance."),
    },
    "exam_reminder": {
        "ru": ("Напоминание об экзамене: {exam_title}", "{name}, экзамен «{exam_title}» начинается {starts_at}. Проверьте камеру, микрофон и сеть."),
        "kk": ("Емтихан туралы еске салу: {exam_title}", "{name}, «{exam_title}» емтиханы {starts_at} басталады. Камера, микрофон және желіні тексеріңіз."),
        "en": ("Exam reminder: {exam_title}", "{name}, the exam “{exam_title}” starts at {starts_at}. Check your camera, microphone and network."),
    },
    "results_released": {
        "ru": ("Результаты опубликованы: {exam_title}", "{name}, результаты экзамена «{exam_title}» опубликованы: {score} ({percent}%)."),
        "kk": ("Нәтижелер жарияланды: {exam_title}", "{name}, «{exam_title}» емтиханының нәтижелері жарияланды: {score} ({percent}%)."),
        "en": ("Results released: {exam_title}", "{name}, results for “{exam_title}” are available: {score} ({percent}%)."),
    },
    "appeal_decision": {
        "ru": ("Решение по апелляции: {exam_title}", "{name}, по вашей апелляции принято решение: {decision}. {comment}"),
        "kk": ("Апелляция бойынша шешім: {exam_title}", "{name}, сіздің апелляцияңыз бойынша шешім қабылданды: {decision}. {comment}"),
        "en": ("Appeal decision: {exam_title}", "{name}, a decision on your appeal has been made: {decision}. {comment}"),
    },
    "incident_escalated": {
        "ru": ("Эскалация инцидента: {exam_title}", "Инцидент {incident_type} по экзамену «{exam_title}» передан на рассмотрение. Требуется решение человека."),
        "kk": ("Инцидент эскалациясы: {exam_title}", "«{exam_title}» емтиханы бойынша {incident_type} инциденті қарауға жіберілді. Адамның шешімі қажет."),
        "en": ("Incident escalated: {exam_title}", "Incident {incident_type} for exam “{exam_title}” has been escalated. A human decision is required."),
    },
    "account_created": {
        "ru": ("Учётная запись создана", "{name}, для вас создана учётная запись в системе прокторинга. Логин: {login}. Пароль передаётся администратором отдельно. {url}"),
        "kk": ("Есептік жазба жасалды", "{name}, сіз үшін прокторинг жүйесінде есептік жазба жасалды. Логин: {login}. Құпиясөзді әкімші жеке береді. {url}"),
        "en": ("Account created", "{name}, an account has been created for you in the proctoring system. Login: {login}. Your password will be provided separately by the administrator. {url}"),
    },
    "password_reset": {
        "ru": ("Пароль сброшен", "{name}, администратор сбросил ваш пароль. Временный пароль передаётся отдельно; смените его при первом входе."),
        "kk": ("Құпиясөз қалпына келтірілді", "{name}, әкімші құпиясөзіңізді қалпына келтірді. Уақытша құпиясөз жеке беріледі; алғашқы кіргенде өзгертіңіз."),
        "en": ("Password reset", "{name}, an administrator has reset your password. The temporary password is provided separately; change it at first login."),
    },
}


class _Safe(dict):
    def __missing__(self, key: str) -> str:
        return ""


def render(template: str, locale: str, context: dict[str, Any]) -> tuple[str, str]:
    tpl = TEMPLATES.get(template)
    if tpl is None:
        raise ValidationFailed(f"Неизвестный шаблон уведомления: {template}")
    subject, body = tpl.get(locale) or tpl["ru"]
    ctx = _Safe(**{k: ("" if v is None else v) for k, v in context.items()})
    return subject.format_map(ctx), body.format_map(ctx)


async def notify(db: AsyncSession, *, organization_id: str, user_id: str | None, channel: str, template: str, context: dict[str, Any], recipient: str | None = None, locale: str | None = None) -> Notification:
    """Создаёт Notification(pending) с текстом по locale пользователя и ставит задачу доставки."""
    if channel not in CHANNELS:
        raise ValidationFailed(f"Недопустимый канал: {channel}")
    user = None
    if user_id:
        user = (await db.execute(select(User).where(User.id == user_id))).scalar_one_or_none()
    loc = locale or (user.locale if user else None) or "ru"
    ctx = {"name": (user.full_name if user else ""), "login": (user.email if user else recipient or ""), "url": settings.frontend_url, **context}
    subject, body = render(template, loc, ctx)
    if recipient is None and user is not None and channel == "email":
        recipient = user.email
    if recipient is None and user is not None and channel == "sms":
        recipient = (user.attributes or {}).get("phone")
    n = Notification(organization_id=organization_id, user_id=user_id, channel=channel, template=template, subject=subject, body=body, recipient=recipient, status="pending", payload={"locale": loc, "context": {k: v for k, v in context.items() if isinstance(v, str | int | float | bool | type(None))}})
    db.add(n)
    await db.flush()
    send_task("worker.tasks.notifications.dispatch", args=[n.id], queue="notifications")
    return n


async def send_bulk(db: AsyncSession, user: CurrentUser, *, user_ids: list[str], group_ids: list[str], channel: str, subject: str, body: str) -> list[Notification]:
    ids = set(user_ids)
    if group_ids:
        ids |= set((await db.execute(select(GroupMember.user_id).join(User, User.id == GroupMember.user_id).where(GroupMember.group_id.in_(group_ids), User.organization_id == user.organization_id))).scalars().all())
    if not ids:
        raise ValidationFailed("Не указаны получатели")
    users = (await db.execute(select(User).where(User.organization_id == user.organization_id, User.id.in_(ids), User.is_active.is_(True)))).scalars().all()
    out = []
    for u in users:
        recipient = u.email if channel == "email" else ((u.attributes or {}).get("phone") if channel == "sms" else None)
        n = Notification(organization_id=user.organization_id, user_id=u.id, channel=channel, template=None, subject=subject, body=body, recipient=recipient, status="pending", payload={"sent_by": user.id})
        db.add(n)
        out.append(n)
    await db.flush()
    for n in out:
        send_task("worker.tasks.notifications.dispatch", args=[n.id], queue="notifications")
    await write_audit(db, action="notifications.send", object_type="notification", object_id=None, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"channel": channel, "subject": subject, "recipients": len(out)}, ip=user.ip, user_agent=user.user_agent)
    return out


async def list_mine(db: AsyncSession, user: CurrentUser, *, unread_only: bool = False, page: int = 1, page_size: int = 50) -> tuple[list[Notification], int]:
    stmt = select(Notification).where(Notification.user_id == user.id, Notification.organization_id == user.organization_id)
    if unread_only:
        stmt = stmt.where(Notification.read_at.is_(None))
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = (await db.execute(stmt.order_by(Notification.created_at.desc()).offset((page - 1) * page_size).limit(page_size))).scalars().all()
    return list(rows), total


async def mark_read(db: AsyncSession, user: CurrentUser, notification_id: str) -> Notification:
    n = (await db.execute(select(Notification).where(Notification.id == notification_id, Notification.user_id == user.id))).scalar_one_or_none()
    if n is None:
        raise NotFound("Уведомление не найдено")
    if n.read_at is None:
        n.read_at = utcnow()
        n.status = "read"
        db.add(n)
    return n


async def mark_all_read(db: AsyncSession, user: CurrentUser) -> int:
    res = await db.execute(update(Notification).where(Notification.user_id == user.id, Notification.read_at.is_(None)).values(read_at=utcnow(), status="read"))
    return int(res.rowcount or 0)


# ------------------------------------------------------------------ доставка (worker)
async def _provider_for(db: AsyncSession, organization_id: str, channel: str):  # noqa: ANN202
    from proctoring_integrations import get_adapter

    provider = "smtp" if channel == "email" else "sms"
    conn = (await db.execute(select(IntegrationConnection).where(IntegrationConnection.organization_id == organization_id, IntegrationConnection.provider == provider, IntegrationConnection.is_enabled.is_(True)).order_by(IntegrationConnection.created_at))).scalars().first()
    if conn is not None:
        return get_adapter(provider, conn.config, secret_ref=conn.secret_ref)
    if channel == "email":
        if settings.smtp_host and not settings.is_test:
            return get_adapter("smtp", {"host": settings.smtp_host, "port": settings.smtp_port, "from": settings.smtp_from, "tls": settings.smtp_tls}, {"username": settings.smtp_user, "password": settings.smtp_password})
        return get_adapter("email_console", {})
    return get_adapter("sms_console" if settings.sms_provider in ("console", "") else "sms", {"console": settings.sms_provider == "console"})


async def deliver(db: AsyncSession, notification_id: str) -> dict[str, Any]:
    """Доставка одного уведомления (вызывается worker'ом; статус sent/failed, attempts, error без секретов)."""
    n = (await db.execute(select(Notification).where(Notification.id == notification_id))).scalar_one_or_none()
    if n is None:
        return {"id": notification_id, "status": "missing"}
    if n.status in ("sent", "read"):
        return {"id": n.id, "status": n.status}
    n.attempts += 1
    try:
        if n.channel == "internal":
            n.status, n.sent_at = "sent", utcnow()
        else:
            if not n.recipient:
                raise ValueError("Не указан получатель")
            provider = await _provider_for(db, n.organization_id, n.channel)
            try:
                if n.channel == "email":
                    await provider.send_email(n.recipient, n.subject or "", n.body)
                else:
                    await provider.send_sms(n.recipient, n.body)
            finally:
                await provider.close()
            n.status, n.sent_at, n.error = "sent", utcnow(), None
    except Exception as exc:  # noqa: BLE001
        n.error = f"{type(exc).__name__}: {exc}"[:1000]
        n.status = "failed" if n.attempts >= MAX_ATTEMPTS else "pending"
        log.warning("notification_delivery_failed", notification_id=n.id, channel=n.channel, attempt=n.attempts, error=type(exc).__name__)
    db.add(n)
    await db.flush()
    return {"id": n.id, "status": n.status, "attempts": n.attempts}


async def deliver_pending(db: AsyncSession, *, limit: int = 100) -> dict[str, Any]:
    rows = (await db.execute(select(Notification.id).where(Notification.status == "pending", Notification.attempts < MAX_ATTEMPTS).order_by(Notification.created_at).limit(limit))).scalars().all()
    stats = {"processed": 0, "sent": 0, "failed": 0, "pending": 0}
    for nid in rows:
        res = await deliver(db, nid)
        stats["processed"] += 1
        stats[res["status"]] = stats.get(res["status"], 0) + 1
    return stats
