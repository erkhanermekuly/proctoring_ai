"""Шифрование секретов интеграций.

Ключ отделён от JWT_SECRET: ротация токенов не делает секреты нерасшифровываемыми,
а MultiFernet позволяет ротацию самого ключа (первый ключ шифрует, остальные читают).
В development при отсутствии ключа используется производный от JWT_SECRET, чтобы стек
поднимался без настройки; вне development ключ обязателен (см. Settings).
"""

import base64
import hashlib
from functools import lru_cache

from cryptography.fernet import Fernet, InvalidToken, MultiFernet

from app.config import get_settings


@lru_cache
def cipher() -> MultiFernet:
    settings = get_settings()
    keys = settings.integration_encryption_keys
    if not keys:
        digest = hashlib.sha256(f"integrations:{settings.jwt_secret}".encode()).digest()
        keys = [base64.urlsafe_b64encode(digest).decode()]
    return MultiFernet([Fernet(key) for key in keys])


def encrypt_secret(value: str | None) -> str | None:
    return cipher().encrypt(value.encode()).decode() if value else None


def decrypt_secret(token: str | None) -> str | None:
    if not token:
        return None
    try:
        return cipher().decrypt(token.encode()).decode()
    except InvalidToken:
        return None
