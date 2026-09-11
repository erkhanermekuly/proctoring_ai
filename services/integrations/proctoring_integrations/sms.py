"""SMS providers (ТЗ §19): консольный и generic HTTP (шаблон url/method/headers/body)."""

from __future__ import annotations

import json
from typing import Any

import httpx

from .base import AdapterError, SmsProvider


class ConsoleSmsProvider(SmsProvider):
    provider = "sms_console"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None) -> None:
        super().__init__(config, secrets)
        self.sent: list[dict[str, Any]] = []

    async def send_sms(self, to: str, text: str) -> dict[str, Any]:
        self.sent.append({"to": to, "text": text})
        return {"status": "sent", "provider": self.provider, "to": to}


class _SafeDict(dict):
    def __missing__(self, key: str) -> str:
        return ""


class HttpSmsProvider(SmsProvider):
    """config: url, method(POST), headers{...}, body (dict|str с плейсхолдерами {to},{text},{sender},{token},{api_key}), sender, timeout_seconds.
    secrets: token/api_key (подставляются в headers/body, никогда не возвращаются)."""

    provider = "sms"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
        super().__init__(config, secrets)
        self.url = str(self.config.get("url") or "")
        if not self.url:
            raise AdapterError("SMS: не задан url")
        self.method = str(self.config.get("method") or "POST").upper()
        self.headers: dict[str, str] = dict(self.config.get("headers") or {"Content-Type": "application/json"})
        self.body: Any = self.config.get("body") or {"to": "{to}", "text": "{text}", "from": "{sender}"}
        self.sender = str(self.config.get("sender") or "Proctoring")
        self.timeout = float(self.config.get("timeout_seconds", 15))
        self._transport = transport

    def _ctx(self, to: str, text: str) -> _SafeDict:
        return _SafeDict(to=to, text=text, sender=self.sender, token=self.secret("token", ""), api_key=self.secret("api_key", ""))

    def _render(self, value: Any, ctx: _SafeDict) -> Any:
        if isinstance(value, str):
            return value.format_map(ctx)
        if isinstance(value, dict):
            return {k: self._render(v, ctx) for k, v in value.items()}
        if isinstance(value, list):
            return [self._render(v, ctx) for v in value]
        return value

    async def send_sms(self, to: str, text: str) -> dict[str, Any]:
        ctx = self._ctx(to, text)
        headers = self._render(self.headers, ctx)
        body = self._render(self.body, ctx)
        kwargs: dict[str, Any] = {"headers": headers}
        if self.method == "GET":
            kwargs["params"] = body if isinstance(body, dict) else {"q": str(body)}
        elif isinstance(body, dict | list):
            kwargs["json"] = body
        else:
            kwargs["content"] = str(body).encode()
        try:
            async with httpx.AsyncClient(transport=self._transport, timeout=self.timeout) as c:
                res = await c.request(self.method, self.url, **kwargs)
        except httpx.HTTPError as exc:
            raise AdapterError(f"SMS: провайдер недоступен ({type(exc).__name__})") from exc
        if res.status_code >= 400:
            raise AdapterError(f"SMS: провайдер ответил {res.status_code}")
        out: dict[str, Any] = {"status": "sent", "provider": self.provider, "to": to, "response_status": res.status_code}
        try:
            data = res.json()
            out["message_id"] = data.get("id") or data.get("message_id") if isinstance(data, dict) else None
        except (ValueError, json.JSONDecodeError):
            pass
        return out

    async def test_connection(self) -> dict[str, Any]:
        return {"ok": True, "provider": self.provider, "url": self.url.split("?")[0]}
