"""MFA учётных записей: TOTP (RFC 6238) и одноразовые коды восстановления (ТЗ §22).

Состояние TOTP (секрет и номер последнего принятого 30-секундного шага) хранится одной
зашифрованной строкой ``users.mfa_secret_encrypted`` (шифр секретов интеграций, MultiFernet
с ротацией ключей). Каждое успешное использование кода перешифровывает строку, а запись
делается условным UPDATE по старому значению (compare-and-swap): повтор кода в том же шаге
и параллельные попытки с одним кодом на разных репликах отклоняются без Redis.
Коды восстановления хранятся только как SHA-256 (80 бит энтропии — перебор хешей бесполезен).
"""

import base64
import hashlib
import hmac
import io
import json
import re
import secrets
import struct
from dataclasses import dataclass
from typing import Literal
from urllib.parse import quote, urlencode

import segno
from cryptography.fernet import InvalidToken
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.integration_secrets import cipher
from app.models import User
from app.timeutils import utc_now

TOTP_PERIOD_SECONDS = 30
TOTP_DIGITS = 6
# ±1 шаг: часы телефона расходятся с сервером на десятки секунд.
TOTP_WINDOW_STEPS = 1
RECOVERY_CODE_COUNT = 10
# 32 символа без похожих (l, o, 0, 1): 16 символов = 80 бит.
RECOVERY_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"
RECOVERY_CODE_LENGTH = 16
_SEPARATORS = re.compile(r"[\s-]+")

MfaMethod = Literal["totp", "recovery"]


@dataclass(frozen=True)
class MfaState:
    secret: str
    last_step: int = 0


def new_secret() -> str:
    """160-битный секрет в base32 без выравнивания (формат приложений-аутентификаторов)."""
    return base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def seal_state(state: MfaState) -> str:
    payload = json.dumps({"v": 1, "s": state.secret, "t": state.last_step}, separators=(",", ":"))
    return cipher().encrypt(payload.encode()).decode()


def open_state(sealed: str | None) -> MfaState | None:
    if not sealed:
        return None
    try:
        payload = json.loads(cipher().decrypt(sealed.encode()))
    except (InvalidToken, ValueError):
        return None
    secret = payload.get("s") if isinstance(payload, dict) else None
    if not isinstance(secret, str) or not secret:
        return None
    last_step = payload.get("t", 0)
    return MfaState(secret=secret, last_step=last_step if isinstance(last_step, int) else 0)


def now_timestamp() -> float:
    return utc_now().timestamp()


def current_step(timestamp: float | None = None) -> int:
    return int((now_timestamp() if timestamp is None else timestamp) // TOTP_PERIOD_SECONDS)


def totp_code(secret: str, step: int) -> str:
    key = base64.b32decode(secret.upper() + "=" * (-len(secret) % 8))
    digest = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return f"{value % 10**TOTP_DIGITS:0{TOTP_DIGITS}d}"


def is_totp_format(code: str) -> bool:
    compact = _SEPARATORS.sub("", code)
    return len(compact) == TOTP_DIGITS and compact.isdigit()


def match_totp(
    secret: str, code: str, *, last_step: int, timestamp: float | None = None
) -> int | None:
    """Номер шага, которому соответствует код, или None. Шаги ≤ last_step не принимаются:
    код нельзя использовать повторно, в том числе внутри того же 30-секундного окна."""
    compact = _SEPARATORS.sub("", code)
    if not is_totp_format(compact):
        return None
    step = current_step(timestamp)
    matched: int | None = None
    for candidate in range(step - TOTP_WINDOW_STEPS, step + TOTP_WINDOW_STEPS + 1):
        if candidate > last_step and hmac.compare_digest(totp_code(secret, candidate), compact):
            matched = candidate
    return matched


def otpauth_uri(secret: str, account: str) -> str:
    issuer = get_settings().mfa_issuer
    label = quote(f"{issuer}:{account}")
    query = urlencode(
        {
            "secret": secret,
            "issuer": issuer,
            "algorithm": "SHA1",
            "digits": TOTP_DIGITS,
            "period": TOTP_PERIOD_SECONDS,
        }
    )
    return f"otpauth://totp/{label}?{query}"


def qr_svg(uri: str) -> str:
    """QR-код как самостоятельный SVG (клиент показывает его через data:image/svg+xml)."""
    buffer = io.BytesIO()
    segno.make(uri, error="m").save(
        buffer,
        kind="svg",
        scale=5,
        border=2,
        dark="#000",
        light="#fff",
        xmldecl=False,
        svgns=True,
        nl=False,
    )
    return buffer.getvalue().decode()


def normalize_recovery_code(code: str) -> str:
    return _SEPARATORS.sub("", code).lower()


def hash_recovery_code(code: str) -> str:
    return hashlib.sha256(normalize_recovery_code(code).encode()).hexdigest()


def generate_recovery_codes() -> list[str]:
    codes: list[str] = []
    for _ in range(RECOVERY_CODE_COUNT):
        raw = "".join(secrets.choice(RECOVERY_ALPHABET) for _ in range(RECOVERY_CODE_LENGTH))
        codes.append("-".join(raw[index : index + 4] for index in range(0, len(raw), 4)))
    return codes


async def _swap_state(
    db: AsyncSession, user_id: str, old_sealed: str, new_state: MfaState, **values: object
) -> bool:
    """Условная запись нового состояния MFA; False — параллельно использован другой код."""
    result = await db.execute(
        update(User)
        .where(User.id == user_id, User.mfa_secret_encrypted == old_sealed)
        .values(mfa_secret_encrypted=seal_state(new_state), **values)
        .execution_options(synchronize_session=False)
    )
    return result.rowcount == 1


async def consume_code(
    db: AsyncSession, user: User, code: str, *, allow_recovery: bool = True
) -> MfaMethod | None:
    """Проверяет TOTP или код восстановления включённой MFA и помечает его использованным.

    Изменения не фиксируются (commit делает вызывающий код вместе с аудитом).
    """
    user_id = user.id
    sealed = user.mfa_secret_encrypted
    state = open_state(sealed)
    if state is None or sealed is None or user.mfa_enabled_at is None:
        return None
    if is_totp_format(code):
        step = match_totp(state.secret, code, last_step=state.last_step)
        if step is None:
            return None
        swapped = await _swap_state(db, user_id, sealed, MfaState(state.secret, step))
        return "totp" if swapped else None
    if not allow_recovery:
        return None
    digest = hash_recovery_code(code)
    stored = list(user.mfa_recovery_codes or [])
    position = next(
        (index for index, item in enumerate(stored) if hmac.compare_digest(item, digest)), None
    )
    if position is None:
        return None
    stored.pop(position)
    swapped = await _swap_state(
        db, user_id, sealed, MfaState(state.secret, state.last_step), mfa_recovery_codes=stored
    )
    return "recovery" if swapped else None
