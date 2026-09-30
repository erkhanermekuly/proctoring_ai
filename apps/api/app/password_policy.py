"""Политика паролей локальных учётных записей (ТЗ §22).

Длина 6–128 символов, пароль не содержит локальную часть e-mail и не сводится к частому
слову или клавиатурной последовательности. Нарушения возвращаются кодами причин, которые
клиент переводит (422 ``PASSWORD_TOO_WEAK``, ``reasons``).
"""

import re

from fastapi import status

from app.errors import api_error

MIN_LENGTH = 6
MAX_LENGTH = 128
# Частые основы паролей: «Password2026!» после удаления цифр и знаков сводится к «password».
COMMON_WORDS = frozenset(
    {
        "abc",
        "admin",
        "administrator",
        "changeme",
        "default",
        "dragon",
        "exam",
        "football",
        "iloveyou",
        "letmein",
        "login",
        "master",
        "monkey",
        "parol",
        "passw",
        "passwd",
        "password",
        "passwrd",
        "proctor",
        "proctoring",
        "qazwsx",
        "qwerty",
        "qwertyuiop",
        "secret",
        "student",
        "sunshine",
        "teacher",
        "test",
        "university",
        "user",
        "welcome",
        "пароль",
        "студент",
        "йцукен",
    }
)
SEQUENCES = (
    "01234567890123456789",
    "98765432109876543210",
    "abcdefghijklmnopqrstuvwxyz",
    "qwertyuiopasdfghjklzxcvbnm",
    "1qaz2wsx3edc4rfv5tgb6yhn",
    "йцукенгшщзхъфывапролджэячсмитьбю",
)
_NON_LETTERS = re.compile(r"[\d\W_]+")


def password_problems(password: str, email: str | None = None) -> list[str]:
    """Коды нарушений: TOO_SHORT, TOO_LONG, CONTAINS_EMAIL, TOO_COMMON."""
    problems: list[str] = []
    if len(password) < MIN_LENGTH:
        problems.append("TOO_SHORT")
    if len(password) > MAX_LENGTH:
        problems.append("TOO_LONG")
    lowered = password.lower()
    local_part = (email or "").split("@", 1)[0].lower()
    if len(local_part) >= 3 and local_part in lowered:
        problems.append("CONTAINS_EMAIL")
    base = _NON_LETTERS.sub("", lowered)
    trivial = (
        len(set(lowered)) <= 3
        or base in COMMON_WORDS
        or any(lowered in sequence for sequence in SEQUENCES)
    )
    if trivial:
        problems.append("TOO_COMMON")
    return problems


def ensure_password_policy(password: str, email: str | None = None) -> None:
    problems = password_problems(password, email)
    if problems:
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "PASSWORD_TOO_WEAK",
            "Password does not satisfy the password policy",
            reasons=problems,
            min_length=MIN_LENGTH,
        )
