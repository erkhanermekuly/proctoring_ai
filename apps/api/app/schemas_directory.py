"""Схемы поиска студентов в Active Directory университета (app.groups_api, app.ad_auth)."""

from pydantic import BaseModel, Field, field_validator

from app.ad_auth import MAX_DIRECTORY_LOGINS, MAX_LOGIN_LENGTH, normalize_login


class DirectoryStatusResponse(BaseModel):
    """Можно ли искать студентов в AD для организации текущего пользователя."""

    enabled: bool


class DirectoryStudent(BaseModel):
    login: str
    full_name: str
    email: str
    # Учётная запись в системе (None — будет создана при добавлении в группу).
    user_id: str | None = None
    in_group: bool = False
    # False — учётная запись есть, но это не активный студент: преподаватель её не добавит.
    addable: bool = True


class DirectoryStudentList(BaseModel):
    items: list[DirectoryStudent]
    # Совпадений больше, чем показано: уточните запрос.
    truncated: bool = False


class DirectoryStudentsRequest(BaseModel):
    logins: list[str] = Field(min_length=1, max_length=MAX_DIRECTORY_LOGINS)

    @field_validator("logins")
    @classmethod
    def clean_logins(cls, values: list[str]) -> list[str]:
        cleaned = []
        for value in values:
            login = normalize_login(value).lower()
            if not login or len(login) > MAX_LOGIN_LENGTH or any(ord(char) < 32 for char in login):
                raise ValueError("login is empty, too long or contains control characters")
            cleaned.append(login)
        return list(dict.fromkeys(cleaned))


class DirectoryStudentsResult(BaseModel):
    group_id: str
    created: int
    added: int
    already_members: int
    member_count: int
