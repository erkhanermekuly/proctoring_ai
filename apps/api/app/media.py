"""Короткоживущие подписанные ссылки на объекты закрытого хранилища.

Ссылка ``/api/v1/media/<token>`` открывается браузером напрямую (``<video src>``, ``<img>``,
скачивание), поэтому авторизация зашита в сам токен: JWT HS256 с отдельным ключом,
выведенным из JWT_SECRET, привязанный к объекту, организации и пользователю, которому
выдан. MinIO наружу не публикуется, access key MinIO не покидает сервер (ТЗ §21).
"""

import hashlib
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from urllib.parse import quote

import jwt

from app.config import get_settings
from app.timeutils import utc_now

TOKEN_TYPE = "media"  # noqa: S105 - тип токена, не секрет
# Типы, которые браузер может показать inline. Всё остальное отдаётся как вложение, чтобы
# загруженный файл (например, HTML или SVG) не исполнился на нашем origin.
INLINE_MEDIA_TYPES = frozenset(
    {
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif",
        "video/webm",
        "video/mp4",
        "audio/webm",
        "audio/mp4",
        "application/pdf",
    }
)


class MediaTokenError(ValueError):
    pass


@dataclass(frozen=True)
class MediaGrant:
    object_key: str
    media_type: str
    filename: str | None
    organization_id: str
    user_id: str
    kind: str
    ref_id: str
    expires_at: datetime
    jti: str


def _key() -> bytes:
    return hashlib.sha256(f"media-token:{get_settings().jwt_secret}".encode()).digest()


def issue_media_url(
    *,
    object_key: str,
    media_type: str,
    filename: str | None,
    organization_id: str,
    user_id: str,
    kind: str,
    ref_id: str,
    ttl_seconds: int | None = None,
    expires_at: datetime | None = None,
) -> tuple[str, datetime]:
    """Возвращает (относительный URL, срок действия). Задайте ttl_seconds или expires_at."""
    settings = get_settings()
    now = utc_now()
    if expires_at is None:
        expires_at = now + timedelta(seconds=ttl_seconds or settings.media_url_ttl_seconds)
    expires_at = min(expires_at, now + timedelta(seconds=settings.media_exam_url_max_seconds))
    claims = {
        "typ": TOKEN_TYPE,
        "key": object_key,
        "mt": media_type,
        "fn": filename,
        "org": organization_id,
        "sub": user_id,
        "kind": kind,
        "ref": ref_id,
        "jti": uuid.uuid4().hex,
        "iat": now,
        "exp": expires_at,
    }
    token = jwt.encode(claims, _key(), algorithm="HS256")
    return f"{settings.api_prefix}/media/{token}", expires_at


def decode_media_token(token: str) -> MediaGrant:
    try:
        claims = jwt.decode(
            token,
            _key(),
            algorithms=["HS256"],
            options={"require": ["exp", "iat", "jti", "key", "typ"]},
        )
    except jwt.PyJWTError as exc:
        raise MediaTokenError("Invalid or expired media token") from exc
    if claims.get("typ") != TOKEN_TYPE:
        raise MediaTokenError("Unexpected token type")
    return MediaGrant(
        object_key=str(claims["key"]),
        media_type=str(claims.get("mt") or "application/octet-stream"),
        filename=claims.get("fn"),
        organization_id=str(claims.get("org") or ""),
        user_id=str(claims.get("sub") or ""),
        kind=str(claims.get("kind") or ""),
        ref_id=str(claims.get("ref") or ""),
        expires_at=datetime.fromtimestamp(int(claims["exp"]), tz=utc_now().tzinfo),
        jti=str(claims["jti"]),
    )


def content_disposition(filename: str | None, *, attachment: bool) -> str:
    disposition = "attachment" if attachment else "inline"
    if not filename:
        return disposition
    ascii_name = filename.encode("ascii", "ignore").decode() or "file"
    ascii_name = ascii_name.replace('"', "").replace("\\", "")
    return f"{disposition}; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename)}"
