"""Registry адаптеров: provider → класс; секреты — только по ссылке (env:VAR | file:/path), никогда не в config/ответах."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from .base import AdapterError, AdapterUnavailable, BaseAdapter

PROVIDERS = ("platonus", "ldap", "oidc", "saml", "moodle_lti", "lti", "lms_rest", "smtp", "email_console", "sms", "sms_console")


def resolve_secrets(secret_ref: str | None) -> dict[str, Any]:
    """`env:NAME` → значение переменной (JSON-объект либо {"token": value}); `file:/path` → JSON-файл либо {"token": содержимое}."""
    if not secret_ref:
        return {}
    kind, _, target = str(secret_ref).partition(":")
    raw: str | None
    if kind == "env":
        raw = os.environ.get(target)
    elif kind == "file":
        p = Path(target)
        raw = p.read_text(encoding="utf-8") if p.is_file() else None
    else:
        raise AdapterError("Неизвестный тип ссылки на секрет (ожидается env: или file:)")
    if raw is None:
        return {}
    raw = raw.strip()
    if raw.startswith("{"):
        try:
            data = json.loads(raw)
            if isinstance(data, dict):
                return data
        except ValueError:
            pass
    return {"token": raw, "password": raw, "client_secret": raw, "bind_password": raw, "api_key": raw}


def get_adapter(provider: str, config: dict[str, Any] | None, secrets: dict[str, Any] | None = None, *, secret_ref: str | None = None, **kwargs: Any) -> BaseAdapter:
    cfg = dict(config or {})
    sec = dict(secrets or {})
    if secret_ref and not sec:
        sec = resolve_secrets(secret_ref)
    p = (provider or "").lower()
    if p == "platonus":
        if cfg.get("mock") or not cfg.get("base_url") or str(cfg.get("base_url")).startswith("mock"):
            from .platonus import MockPlatonusAdapter

            return MockPlatonusAdapter(cfg, sec)
        from .platonus import PlatonusAdapter

        return PlatonusAdapter(cfg, sec, **kwargs)
    if p == "ldap":
        from .ldap import LdapAdapter

        return LdapAdapter(cfg, sec, **kwargs)
    if p == "oidc":
        from .oidc import OidcAdapter

        return OidcAdapter(cfg, sec, **kwargs)
    if p == "saml":
        from .saml import SamlAdapter

        return SamlAdapter(cfg, sec)
    if p in ("moodle_lti", "lti"):
        from .lti import LtiAdapter

        return LtiAdapter(cfg, sec, **kwargs)
    if p == "smtp":
        if cfg.get("console") or not cfg.get("host"):
            from .email import ConsoleEmailProvider

            return ConsoleEmailProvider(cfg, sec)
        from .email import SmtpEmailProvider

        return SmtpEmailProvider(cfg, sec)
    if p == "email_console":
        from .email import ConsoleEmailProvider

        return ConsoleEmailProvider(cfg, sec)
    if p == "sms":
        if cfg.get("console") or not cfg.get("url"):
            from .sms import ConsoleSmsProvider

            return ConsoleSmsProvider(cfg, sec)
        from .sms import HttpSmsProvider

        return HttpSmsProvider(cfg, sec, **kwargs)
    if p == "sms_console":
        from .sms import ConsoleSmsProvider

        return ConsoleSmsProvider(cfg, sec)
    raise AdapterUnavailable(f"Провайдер не поддерживается: {provider}")
