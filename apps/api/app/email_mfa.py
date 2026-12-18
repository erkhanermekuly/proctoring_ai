"""Administrator sign-in via a registered mailbox. Never trust the submitted destination."""

import asyncio
import hmac
import re
import secrets
import smtplib
import ssl
from email.message import EmailMessage
from pathlib import Path

from redis.exceptions import RedisError

from app.config import get_settings
from app.errors import api_error
from app.rate_limit import rate_limited_error
from app.redis_client import get_redis

QUICK = "quick-administrator@dev.example.edu"


def eligible(user):
    cfg = get_settings()
    return (
        cfg.is_development
        and user.mfa_enabled_at is None
        and any(r.code == "ADMINISTRATOR" for r in user.roles)
        and bool(
            (cfg.dev_email_mailbox and user.email == QUICK)
            or (cfg.admin_smtp_host and cfg.admin_smtp_from and user.email != QUICK)
        )
    )


def digest(jti, user, code):
    value = f"email-mfa:{jti}:{user.id}:{user.email}:{code}"
    return hmac.digest(get_settings().jwt_secret.encode(), value.encode(), "sha256").hex()


def deliver(address, code, *, change=False):
    cfg = get_settings()
    msg = EmailMessage()
    msg["Subject"] = "Proctoring — подтверждение входа"
    msg["To"] = address
    msg["From"] = cfg.admin_smtp_from or "proctoring@dev.example.edu"
    msg.set_content(
        f"Код входа в Proctoring: {code}\n"
        "Он действует до окончания шага входа (до 5 минут). Никому не сообщайте код. "
        "Если вы не входили, смените пароль."
    )
    if change:
        msg.replace_header("Subject", "Proctoring — подтверждение нового адреса")
        msg.set_content(
            f"Код для смены почты администратора: {code}\n"
            "Действует 5 минут. Если вы не меняли почту, никому не сообщайте код."
        )
    if cfg.is_development and cfg.dev_email_mailbox and address == QUICK:
        # DEV only. Private tmpfs mounted solely in the API container.
        Path("/run/dev-mail/latest.eml").write_bytes(msg.as_bytes())
        return
    context = ssl.create_default_context()
    host, port = cfg.admin_smtp_host, cfg.admin_smtp_port
    with (
        smtplib.SMTP_SSL(host, port, timeout=7, context=context)
        if port == 465
        else smtplib.SMTP(host, port, timeout=7)
    ) as smtp:
        if port != 465:
            smtp.starttls(context=context)
        if cfg.admin_smtp_user:
            smtp.login(cfg.admin_smtp_user, cfg.admin_smtp_password)
        smtp.send_message(msg, from_addr=cfg.admin_smtp_from, to_addrs=[address])


def unavailable():
    return api_error(503, "MAIL_UNAVAILABLE", "Email service unavailable")


async def send(user, jti, remaining, limiter):
    for limit, window in ((1, 60), (6, 3600)):
        decision = await limiter.consume(f"email-send:{window}:{user.id}", limit, window)
        if decision.limited:
            raise rate_limited_error(decision.retry_after)
    code = f"{secrets.randbelow(1000000):06d}"
    key = "email-mfa:" + jti
    try:
        # A consumed challenge stays closed even during a concurrent resend.
        ok = await get_redis().eval(
            """if redis.call('GET',KEYS[1]) == 'used' then return 0 end
            redis.call('SET',KEYS[1],ARGV[1],'EX',ARGV[2])
            return 1""",
            1,
            key,
            digest(jti, user, code),
            remaining,
        )
        if not ok:
            raise api_error(401, "MFA_TOKEN_INVALID", "Sign in again")
        await asyncio.to_thread(deliver, user.email, code)
    except (RedisError, OSError, ValueError) as exc:
        raise unavailable() from exc


async def consume(user, jti, remaining, code):
    if not re.fullmatch("[0-9]{6}", code):
        return None
    try:
        ok = await get_redis().eval(
            """if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
            redis.call('SET',KEYS[1],'used','EX',ARGV[2])
            return 1""",
            1,
            "email-mfa:" + jti,
            digest(jti, user, code),
            remaining,
        )
    except RedisError as exc:
        raise unavailable() from exc
    return "email" if ok else None
