"""Adapter/provider layer интеграций (ТЗ §19, ADR-008): Platonus, LDAP/AD, OIDC, SAML, LTI 1.3, SMTP, SMS.

Внешние системы подключаются только через адаптеры; бизнес-логика API/worker не зависит от vendor API.
"""

from .base import (
    AdapterError,
    AdapterUnavailable,
    BaseAdapter,
    DirectoryProvider,
    EmailProvider,
    ExternalCourse,
    ExternalExam,
    ExternalGroup,
    ExternalUser,
    IdentityProvider,
    LmsProvider,
    ResultPush,
    SisProvider,
    SmsProvider,
)
from .registry import get_adapter, resolve_secrets

__all__ = [
    "AdapterError", "AdapterUnavailable", "BaseAdapter", "DirectoryProvider", "EmailProvider", "ExternalCourse", "ExternalExam",
    "ExternalGroup", "ExternalUser", "IdentityProvider", "LmsProvider", "ResultPush", "SisProvider", "SmsProvider",
    "get_adapter", "resolve_secrets",
]
