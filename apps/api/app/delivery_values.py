"""Проверка формы ``value`` ответа студента по типу вопроса.

Канонические форматы — docs/api/contracts.md, «Канонические форматы ответов». ``null``
допустим для любого типа (ответ очищен). Неверная форма → 422 ``ANSWER_INVALID`` с полем
``reason``; так «отравленное» значение не доходит до оценивания и worker'а.
"""

import math
from typing import Any
from urllib.parse import unquote

from app.delivery_view import matching_target_texts
from app.models import MediaFile, MediaKind, MediaStatus, Question, QuestionType

FILE_VALUE_KEYS = frozenset({"file_id", "name", "size", "type", "sha256"})
# Допустимые файлы ответа: тип → (расширение, сигнатуры начала файла).
ANSWER_FILE_TYPES: dict[str, tuple[str, tuple[bytes, ...]]] = {
    "image/png": ("png", (b"\x89PNG\r\n\x1a\n",)),
    "image/jpeg": ("jpg", (b"\xff\xd8\xff",)),
    "image/webp": ("webp", (b"RIFF",)),
    "application/pdf": ("pdf", (b"%PDF-",)),
}
FORBIDDEN_FILENAME_CHARS = set('<>:"|?*')
TEXT_TYPES = frozenset(
    {QuestionType.SHORT_TEXT, QuestionType.ESSAY, QuestionType.FILL_IN_THE_BLANK}
)


class AnswerValueError(ValueError):
    """Значение не соответствует типу вопроса; ``reason`` — машинный код причины."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _option_ids(value: Any, reason: str = "expected_option_ids") -> list[str]:
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise AnswerValueError(reason)
    if len(set(value)) != len(value):
        raise AnswerValueError("duplicate_option")
    return value


def check_answer_value(question: Question, value: Any) -> str | None:
    """Проверяет форму ``value``. Для IMAGE_FILE возвращает ``file_id``, который вызывающий
    сверяет с ``media_files`` (:func:`check_file_value`)."""
    if value is None:
        return None
    kind = question.question_type
    options = {option.id for option in question.options}
    if kind == QuestionType.SINGLE_CHOICE:
        if not isinstance(value, str):
            raise AnswerValueError("expected_option_id")
        if value not in options:
            raise AnswerValueError("unknown_option")
    elif kind == QuestionType.MULTIPLE_CHOICE:
        if not set(_option_ids(value)) <= options:
            raise AnswerValueError("unknown_option")
    elif kind == QuestionType.ORDERING:
        chosen = _option_ids(value)
        if set(chosen) != options or len(chosen) != len(options):
            raise AnswerValueError("expected_permutation")
    elif kind == QuestionType.TRUE_FALSE:
        if not isinstance(value, bool):
            raise AnswerValueError("expected_boolean")
    elif kind == QuestionType.MATCHING:
        if not isinstance(value, dict):
            raise AnswerValueError("expected_mapping")
        target_count = len(matching_target_texts(question))
        for left_id, target in value.items():
            if left_id not in options:
                raise AnswerValueError("unknown_option")
            if isinstance(target, bool) or not isinstance(target, int):
                raise AnswerValueError("expected_target_index")
            if not 0 <= target < target_count:
                raise AnswerValueError("unknown_target")
    elif kind == QuestionType.NUMERIC:
        if isinstance(value, bool) or not isinstance(value, int | float):
            raise AnswerValueError("expected_number")
        if not math.isfinite(value):
            raise AnswerValueError("expected_number")
    elif kind in TEXT_TYPES:
        if not isinstance(value, str):
            raise AnswerValueError("expected_text")
    elif kind == QuestionType.IMAGE_FILE:
        if not isinstance(value, dict) or set(value) != FILE_VALUE_KEYS:
            raise AnswerValueError("expected_file")
        file_id = value["file_id"]
        if not isinstance(file_id, str) or not 1 <= len(file_id) <= 36:
            raise AnswerValueError("expected_file")
        return file_id
    return None


def file_value(media: MediaFile) -> dict[str, Any]:
    """Каноническое значение ответа IMAGE_FILE для сохранённого файла."""
    return {
        "file_id": media.id,
        "name": media.filename,
        "size": int(media.size_bytes),
        "type": media.media_type,
        "sha256": media.sha256,
    }


def check_file_value(
    value: dict[str, Any], media: MediaFile | None, *, session_id: str, question_id: str
) -> None:
    """Файл должен быть загружен в эту сессию к этому вопросу, метаданные — совпадать."""
    if (
        media is None
        or media.kind != MediaKind.ANSWER_FILE
        or media.session_id != session_id
        or media.question_id != question_id
        or media.status != MediaStatus.AVAILABLE
        or media.deleted_at is not None
    ):
        raise AnswerValueError("unknown_file")
    if value != file_value(media):
        raise AnswerValueError("file_metadata_mismatch")


def safe_filename(raw: str | None, extension: str) -> str:
    """Имя из X-Filename (URL-encoded): без пути, управляющих символов и с ограничением длины."""
    name = unquote(raw or "", errors="replace").replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(ch for ch in name if ch.isprintable() and ch not in FORBIDDEN_FILENAME_CHARS)
    name = name.strip().strip(".").strip()
    if not name:
        return f"answer.{extension}"
    if len(name) > 200:
        stem, dot, suffix = name.rpartition(".")
        name = f"{stem[:180]}.{suffix[:10]}" if dot and stem else name[:200]
    return name


def signature_matches(media_type: str, head: bytes) -> bool:
    if media_type == "image/webp":
        return len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP"
    return any(head.startswith(signature) for signature in ANSWER_FILE_TYPES[media_type][1])
