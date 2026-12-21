import asyncio
import os

from sqlalchemy import select

from app.db import SessionFactory
from app.models import AuditLog, Organization, Permission, Role, User
from app.password_policy import MIN_LENGTH
from app.security import hash_password

PERMISSIONS = {
    "users.read": "Просмотр пользователей организации",
    "users.create": "Создание пользователей организации",
    "users.roles.manage": "Назначение ролей пользователям",
    "users.manage": "Блокировка пользователей, сброс пароля и MFA",
    "groups.manage": "Управление группами и импорт пользователей",
    "groups.manage.own": "Свои группы: создание, добавление и импорт студентов",
    "audit.read": "Просмотр журнала аудита организации",
    "questions.manage": "Управление банками и вопросами",
    "exams.manage": "Управление экзаменами",
    "exams.oversee": "Доступ ко всем экзаменам организации (надзорные роли)",
    "exams.grade": "Ручное оценивание открытых ответов",
    "exams.read": "Просмотр назначенных экзаменов",
    "sessions.self": "Управление собственной экзаменационной сессией",
    "proctoring.review": "Review инцидентов прокторинга",
    "proctoring.control": "Управление ходом сессии: сообщения, ручные инциденты, завершение",
    "identity.review": "Просмотр и подтверждение снимков проверки личности",
    "identity.enroll": "Очная регистрация эталона лица студента",
    "appeals.resolve": "Рассмотрение апелляций",
    "policies.manage": "Управление политиками прокторинга",
    "reports.read": "Просмотр и экспорт отчётов",
    "integrations.manage": "Управление внешними интеграциями",
}

ROLE_PERMISSIONS = {
    "STUDENT": {"exams.read", "sessions.self"},
    "TEACHER": {
        "users.read",
        "groups.manage.own",
        "questions.manage",
        "exams.manage",
        "exams.grade",
        # Регистрирует эталон лица очно, но снимки и эталоны не видит (нет identity.review).
        "identity.enroll",
        "proctoring.review",
        "proctoring.control",
        "reports.read",
    },
    # Проктор и экзаменационная комиссия — одна и та же роль надзора (по решению заказчика):
    # все экзамены организации, живое управление попыткой, апелляции, отчёты, аудит.
    # EXAM_COMMITTEE сохранена для совместимости учётных записей и не предлагается при входе.
    "PROCTOR": {
        "users.read",
        "proctoring.review",
        "proctoring.control",
        "identity.review",
        "exams.oversee",
        "appeals.resolve",
        "audit.read",
        "reports.read",
    },
    "ADMINISTRATOR": set(PERMISSIONS),
    "EXAM_COMMITTEE": {
        "users.read",
        "proctoring.review",
        "proctoring.control",
        "identity.review",
        "exams.oversee",
        "appeals.resolve",
        "audit.read",
        "reports.read",
    },
}


def required_environment(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise RuntimeError(f"{name} is required")
    return value


async def bootstrap() -> None:
    organization_name = required_environment("BOOTSTRAP_ORGANIZATION_NAME")
    organization_slug = required_environment("BOOTSTRAP_ORGANIZATION_SLUG").lower()
    admin_email = required_environment("BOOTSTRAP_ADMIN_EMAIL").lower()
    # Пароль нужен только при создании администратора: повторный запуск (после обновления,
    # чтобы выдать ролям новые права) не требует хранить пароль в окружении.
    admin_password = os.getenv("BOOTSTRAP_ADMIN_PASSWORD", "").strip()

    async with SessionFactory() as db:
        organization = await db.scalar(
            select(Organization).where(Organization.slug == organization_slug)
        )
        if organization is None:
            organization = Organization(name=organization_name, slug=organization_slug)
            db.add(organization)
            await db.flush()

        permissions: dict[str, Permission] = {}
        for code, description in PERMISSIONS.items():
            permission = await db.scalar(select(Permission).where(Permission.code == code))
            if permission is None:
                permission = Permission(code=code, description=description)
                db.add(permission)
                await db.flush()
            permissions[code] = permission

        roles: dict[str, Role] = {}
        for code, permission_codes in ROLE_PERMISSIONS.items():
            role = await db.scalar(
                select(Role).where(Role.organization_id == organization.id, Role.code == code)
            )
            if role is None:
                role = Role(
                    organization_id=organization.id,
                    code=code,
                    name=code.replace("_", " ").title(),
                    is_system=True,
                )
                db.add(role)
            role.permissions = [permissions[item] for item in sorted(permission_codes)]
            roles[code] = role

        admin = await db.scalar(
            select(User).where(
                User.organization_id == organization.id,
                User.email == admin_email,
            )
        )
        if admin is None:
            if len(admin_password) < MIN_LENGTH:
                raise RuntimeError(
                    f"BOOTSTRAP_ADMIN_PASSWORD (at least {MIN_LENGTH} characters) is required "
                    "to create the first administrator"
                )
            admin = User(
                organization_id=organization.id,
                email=admin_email,
                full_name="System Administrator",
                password_hash=hash_password(admin_password),
                roles=[roles["ADMINISTRATOR"]],
                # Первый вход: администратор сразу меняет пароль из окружения и
                # подключает MFA (обязательна для роли).
                must_change_password=True,
            )
            db.add(admin)
            await db.flush()
            db.add(
                AuditLog(
                    organization_id=organization.id,
                    actor_id=admin.id,
                    action="system.bootstrap_admin_created",
                    object_type="user",
                    object_id=admin.id,
                    new_values={"email": admin.email, "roles": ["ADMINISTRATOR"]},
                )
            )
        await db.commit()


if __name__ == "__main__":
    asyncio.run(bootstrap())
