"""RBAC: роли и permissions (ТЗ §4). Backend — граница доверия; frontend лишь скрывает UI."""

from __future__ import annotations

from enum import StrEnum


class RoleCode(StrEnum):
    STUDENT = "student"
    TEACHER = "teacher"
    PROCTOR = "proctor"
    ADMIN = "admin"
    COMMITTEE = "committee"
    SUPER_ADMIN = "super_admin"


class Perm(StrEnum):
    # пользователи и организация
    USERS_READ = "users:read"
    USERS_WRITE = "users:write"
    ROLES_MANAGE = "roles:manage"
    GROUPS_MANAGE = "groups:manage"
    ORGS_MANAGE = "orgs:manage"
    # учебный контент
    COURSES_READ = "courses:read"
    COURSES_WRITE = "courses:write"
    QUESTIONS_READ = "questions:read"
    QUESTIONS_WRITE = "questions:write"
    QUESTIONS_IMPORT_EXPORT = "questions:import_export"
    EXAMS_READ = "exams:read"
    EXAMS_WRITE = "exams:write"
    EXAMS_PUBLISH = "exams:publish"
    EXAMS_ASSIGN = "exams:assign"
    # сессии и результаты
    SESSIONS_TAKE = "sessions:take"
    SESSIONS_READ = "sessions:read"
    SESSIONS_MANAGE = "sessions:manage"
    RESULTS_READ_OWN = "results:read_own"
    RESULTS_READ = "results:read"
    RESULTS_GRADE = "results:grade"
    RESULTS_EXPORT = "results:export"
    RESULTS_OVERRIDE = "results:override"
    # прокторинг
    PROCTOR_LIVE = "proctor:live"
    PROCTOR_MESSAGE = "proctor:message"
    PROCTOR_TERMINATE = "proctor:terminate"
    INCIDENTS_READ = "incidents:read"
    INCIDENTS_REVIEW = "incidents:review"
    INCIDENTS_FINAL = "incidents:final"
    INCIDENTS_CREATE_MANUAL = "incidents:create_manual"
    INCIDENTS_ESCALATE = "incidents:escalate"
    EVIDENCE_READ = "evidence:read"
    EVIDENCE_DOWNLOAD = "evidence:download"
    BIOMETRICS_READ = "biometrics:read"
    BIOMETRICS_MANAGE = "biometrics:manage"
    RISK_READ = "risk:read"
    # отчёты и апелляции
    REPORTS_READ = "reports:read"
    REPORTS_EXPORT = "reports:export"
    APPEALS_SUBMIT = "appeals:submit"
    APPEALS_READ = "appeals:read"
    APPEALS_DECIDE = "appeals:decide"
    # администрирование
    POLICIES_MANAGE = "policies:manage"
    # чтение политик и AI-настроек отделено от управления: пороги детекторов и чувствительность
    # показывают, при каких значениях сработает слежение, поэтому студенту они недоступны (ТЗ §22)
    POLICIES_READ = "policies:read"
    AI_MANAGE = "ai:manage"
    AI_READ = "ai:read"
    SETTINGS_MANAGE = "settings:manage"
    INTEGRATIONS_MANAGE = "integrations:manage"
    RETENTION_MANAGE = "retention:manage"
    LOCALIZATION_MANAGE = "localization:manage"
    AUDIT_READ = "audit:read"
    MONITORING_READ = "monitoring:read"
    NOTIFICATIONS_SEND = "notifications:send"
    # SaaS
    TENANTS_MANAGE = "tenants:manage"
    BRANDING_MANAGE = "branding:manage"


PERMISSION_DESCRIPTIONS: dict[str, str] = {
    Perm.POLICIES_READ: "Чтение политик прокторинга: пороги детекторов и чувствительность недоступны студенту (ТЗ §22)",
    Perm.AI_READ: "Чтение AI-моделей, профилей риска и каталога событий — отдельно от права на их изменение (ТЗ §22)",
    Perm.RESULTS_OVERRIDE: "Изменение ответа после финальной отправки — только административная процедура с аудитом (ТЗ §11)",
    Perm.EVIDENCE_READ: "Просмотр evidence — аудируется (ТЗ §16)",
    Perm.BIOMETRICS_READ: "Доступ к биометрическим данным — раздельное право (ТЗ §22)",
    Perm.BIOMETRICS_MANAGE: "Загрузка и удаление эталонных фото для face verification — аудируется (ТЗ §12, §22)",
    Perm.INCIDENTS_FINAL: "Итоговые решения по спорным случаям (Exam Committee)",
}

_STUDENT = {Perm.SESSIONS_TAKE, Perm.RESULTS_READ_OWN, Perm.APPEALS_SUBMIT, Perm.EXAMS_READ}
_TEACHER = {
    Perm.COURSES_READ, Perm.COURSES_WRITE, Perm.QUESTIONS_READ, Perm.QUESTIONS_WRITE, Perm.QUESTIONS_IMPORT_EXPORT,
    Perm.EXAMS_READ, Perm.EXAMS_WRITE, Perm.EXAMS_PUBLISH, Perm.EXAMS_ASSIGN,
    Perm.SESSIONS_READ, Perm.RESULTS_READ, Perm.RESULTS_GRADE, Perm.RESULTS_EXPORT,
    Perm.INCIDENTS_READ, Perm.INCIDENTS_REVIEW, Perm.INCIDENTS_ESCALATE, Perm.EVIDENCE_READ, Perm.RISK_READ,
    Perm.REPORTS_READ, Perm.REPORTS_EXPORT, Perm.APPEALS_READ, Perm.USERS_READ,
    # преподаватель выбирает политику и AI-профиль при создании экзамена
    Perm.POLICIES_READ, Perm.AI_READ,
}
_PROCTOR = {
    Perm.EXAMS_READ, Perm.SESSIONS_READ, Perm.PROCTOR_LIVE, Perm.PROCTOR_MESSAGE, Perm.PROCTOR_TERMINATE,
    Perm.INCIDENTS_READ, Perm.INCIDENTS_REVIEW, Perm.INCIDENTS_CREATE_MANUAL, Perm.INCIDENTS_ESCALATE,
    Perm.EVIDENCE_READ, Perm.RISK_READ, Perm.USERS_READ,
    # консоль проктора показывает каталог типов событий (GET /ai/catalog)
    Perm.AI_READ,
}
_COMMITTEE = {
    Perm.EXAMS_READ, Perm.SESSIONS_READ, Perm.RESULTS_READ, Perm.INCIDENTS_READ, Perm.INCIDENTS_REVIEW,
    Perm.INCIDENTS_FINAL, Perm.EVIDENCE_READ, Perm.EVIDENCE_DOWNLOAD, Perm.RISK_READ, Perm.REPORTS_READ,
    Perm.APPEALS_READ, Perm.APPEALS_DECIDE, Perm.USERS_READ,
    # комиссия разбирает спорные случаи и должна видеть, по какому профилю считался риск
    Perm.POLICIES_READ, Perm.AI_READ,
}
_ADMIN = {p for p in Perm if p not in {Perm.TENANTS_MANAGE, Perm.BRANDING_MANAGE}}
_SUPER_ADMIN = set(Perm)

ROLE_PERMISSIONS: dict[str, set[str]] = {
    RoleCode.STUDENT: {str(p) for p in _STUDENT},
    RoleCode.TEACHER: {str(p) for p in _TEACHER},
    RoleCode.PROCTOR: {str(p) for p in _PROCTOR},
    RoleCode.COMMITTEE: {str(p) for p in _COMMITTEE},
    RoleCode.ADMIN: {str(p) for p in _ADMIN},
    RoleCode.SUPER_ADMIN: {str(p) for p in _SUPER_ADMIN},
}

ROLE_TITLES: dict[str, dict[str, str]] = {
    RoleCode.STUDENT: {"ru": "Студент", "kk": "Студент", "en": "Student"},
    RoleCode.TEACHER: {"ru": "Преподаватель", "kk": "Оқытушы", "en": "Teacher"},
    RoleCode.PROCTOR: {"ru": "Проктор", "kk": "Проктор", "en": "Proctor"},
    RoleCode.ADMIN: {"ru": "Администратор", "kk": "Әкімші", "en": "Administrator"},
    RoleCode.COMMITTEE: {"ru": "Экзаменационная комиссия", "kk": "Емтихан комиссиясы", "en": "Exam Committee"},
    RoleCode.SUPER_ADMIN: {"ru": "Супер-администратор (SaaS)", "kk": "Супер-әкімші (SaaS)", "en": "Super Admin (SaaS)"},
}

ADMIN_ROLES = {RoleCode.ADMIN.value, RoleCode.SUPER_ADMIN.value}


def permissions_for_roles(roles: list[str] | set[str]) -> set[str]:
    out: set[str] = set()
    for r in roles:
        out |= ROLE_PERMISSIONS.get(r, set())
    return out
