"""Импорт пользователей из CSV (ТЗ §10): разбор, проверка и запись.

Формат: UTF-8 (BOM допускается), первая строка — заголовок ``email,full_name,role,group,
password`` (порядок столбцов любой, обязательны email и full_name; разделитель «,» или «;»
— Excel в русской локали сохраняет CSV через «;»). Роль по умолчанию STUDENT. Пустой пароль
→ генерируется временный; всем импортированным пользователям требуется сменить пароль при
первом входе. Существующие пользователи пропускаются (членство в группе добавляется).
"""

import asyncio
import csv
import io
from dataclasses import dataclass, field

from pydantic import EmailStr, TypeAdapter, ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.password_policy import password_problems
from app.schemas_accounts import UserImportError

MAX_IMPORT_BYTES = 1024 * 1024
MAX_IMPORT_ROWS = 2000
HASH_CONCURRENCY = 4
REQUIRED_COLUMNS = ("email", "full_name")
KNOWN_COLUMNS = ("email", "full_name", "role", "group", "password")
_email_adapter = TypeAdapter(EmailStr)


@dataclass
class ImportRow:
    line: int
    email: str
    full_name: str
    role: str
    group: str | None
    password: str | None


@dataclass
class ParsedImport:
    rows: list[ImportRow] = field(default_factory=list)
    errors: list[UserImportError] = field(default_factory=list)


def _error(line: int, code: str, message: str, **extra: str | None) -> UserImportError:
    return UserImportError(line=line, code=code, message=message, **extra)


def _delimiter(header_line: str) -> str:
    return ";" if header_line.count(";") > header_line.count(",") else ","


def parse_users_csv(raw: bytes) -> ParsedImport:
    """Разбор без обращения к БД: форма строк, e-mail, политика паролей, дубли в файле."""
    parsed = ParsedImport()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        parsed.errors.append(_error(1, "CSV_ENCODING", "The file must be UTF-8 encoded"))
        return parsed
    lines = text.splitlines()
    if not lines or not lines[0].strip():
        parsed.errors.append(_error(1, "CSV_HEADER_INVALID", "The header line is missing"))
        return parsed
    reader = csv.reader(io.StringIO(text), delimiter=_delimiter(lines[0]))
    header = [column.strip().lower() for column in next(reader)]
    missing = [column for column in REQUIRED_COLUMNS if column not in header]
    if missing:
        parsed.errors.append(
            _error(1, "CSV_HEADER_INVALID", f"Missing columns: {', '.join(missing)}")
        )
        return parsed
    index = {column: header.index(column) for column in KNOWN_COLUMNS if column in header}
    seen: dict[str, int] = {}
    data_rows = 0
    for values in reader:
        line = reader.line_num
        if not any(value.strip() for value in values):
            continue
        data_rows += 1
        if data_rows > MAX_IMPORT_ROWS:
            parsed.errors.append(
                _error(line, "TOO_MANY_ROWS", f"At most {MAX_IMPORT_ROWS} users per import")
            )
            break

        def cell(name: str, row: list[str] = values) -> str:
            position = index.get(name)
            return row[position].strip() if position is not None and position < len(row) else ""

        row = _validate_row(line, cell, seen, parsed.errors)
        if row is not None:
            parsed.rows.append(row)
    return parsed


def _validate_row(line, cell, seen: dict[str, int], errors: list[UserImportError]):  # noqa: ANN001, ANN202
    raw_email = cell("email").lower()
    try:
        email = str(_email_adapter.validate_python(raw_email)).lower()
    except ValidationError:
        errors.append(_error(line, "EMAIL_INVALID", "E-mail is not valid", email=raw_email))
        return None
    if email in seen:
        errors.append(
            _error(line, "DUPLICATE_IN_FILE", f"Duplicate of line {seen[email]}", email=email)
        )
        return None
    seen[email] = line
    full_name = " ".join(cell("full_name").split())
    if not 2 <= len(full_name) <= 255:
        errors.append(_error(line, "FULL_NAME_INVALID", "Full name is required", email=email))
        return None
    group = " ".join(cell("group").split()) or None
    if group is not None and len(group) > 255:
        errors.append(_error(line, "GROUP_INVALID", "Group name is too long", email=email))
        return None
    password = cell("password") or None
    if password is not None:
        problems = password_problems(password, email)
        if problems:
            errors.append(
                _error(
                    line, "PASSWORD_TOO_WEAK", ", ".join(problems), email=email, field="password"
                )
            )
            return None
    role = (cell("role") or "STUDENT").upper()
    return ImportRow(line, email, full_name, role, group, password)


async def existing_by_email(
    db: AsyncSession, organization_id: str, emails: list[str]
) -> dict[str, str]:
    from app.models import User

    found: dict[str, str] = {}
    for start in range(0, len(emails), 500):
        chunk = emails[start : start + 500]
        rows = await db.execute(
            select(User.email, User.id).where(
                User.organization_id == organization_id, User.email.in_(chunk)
            )
        )
        found.update({email.lower(): user_id for email, user_id in rows})
    return found


async def hash_all(passwords: list[tuple[str, bool]]) -> list[str]:
    """(пароль, сгенерирован?) → хеши; параллельно в пуле потоков, не больше 4 одновременно."""
    from app.security import hash_password_async, hash_temporary_password_async

    semaphore = asyncio.Semaphore(HASH_CONCURRENCY)

    async def one(password: str, generated: bool) -> str:
        async with semaphore:
            if generated:
                return await hash_temporary_password_async(password)
            return await hash_password_async(password)

    return list(await asyncio.gather(*(one(value, generated) for value, generated in passwords)))
