"""Email providers (ТЗ §19 SMTP): aiosmtplib и консольный (dev/test)."""

from __future__ import annotations

from email.message import EmailMessage
from typing import Any

from .base import AdapterError, EmailProvider


class ConsoleEmailProvider(EmailProvider):
    provider = "email_console"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None) -> None:
        super().__init__(config, secrets)
        self.sent: list[dict[str, Any]] = []

    async def send_email(self, to: str, subject: str, body: str, *, html: str | None = None) -> dict[str, Any]:
        self.sent.append({"to": to, "subject": subject, "body": body, "html": html})
        return {"status": "sent", "provider": self.provider, "to": to}


class SmtpEmailProvider(EmailProvider):
    """config: host, port(25), from, tls(start_tls), ssl(use_tls), timeout_seconds. secrets: username, password."""

    provider = "smtp"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None) -> None:
        super().__init__(config, secrets)
        self.host = str(self.config.get("host") or "")
        if not self.host:
            raise AdapterError("SMTP: не задан host")
        self.port = int(self.config.get("port") or 25)
        self.sender = str(self.config.get("from") or "proctoring@example.edu")
        self.start_tls = bool(self.config.get("tls", False))
        self.use_tls = bool(self.config.get("ssl", False))
        self.timeout = float(self.config.get("timeout_seconds", 20))

    def build_message(self, to: str, subject: str, body: str, *, html: str | None = None) -> EmailMessage:
        msg = EmailMessage()
        msg["From"] = self.sender
        msg["To"] = to
        msg["Subject"] = subject
        msg.set_content(body)
        if html:
            msg.add_alternative(html, subtype="html")
        return msg

    async def send_email(self, to: str, subject: str, body: str, *, html: str | None = None) -> dict[str, Any]:
        import aiosmtplib

        msg = self.build_message(to, subject, body, html=html)
        try:
            await aiosmtplib.send(msg, hostname=self.host, port=self.port, username=self.secret("username"), password=self.secret("password"), start_tls=self.start_tls or None, use_tls=self.use_tls, timeout=self.timeout)
        except (aiosmtplib.SMTPException, OSError) as exc:
            raise AdapterError(f"SMTP: отправка не удалась ({type(exc).__name__})") from exc
        return {"status": "sent", "provider": self.provider, "to": to}

    async def test_connection(self) -> dict[str, Any]:
        import aiosmtplib

        try:
            client = aiosmtplib.SMTP(hostname=self.host, port=self.port, use_tls=self.use_tls, timeout=self.timeout)
            await client.connect()
            if self.start_tls:
                await client.starttls()
            await client.quit()
        except (aiosmtplib.SMTPException, OSError) as exc:
            raise AdapterError(f"SMTP недоступен ({type(exc).__name__})") from exc
        return {"ok": True, "provider": self.provider}
