"""Генератор ER-диаграммы и словаря данных по SQLAlchemy-моделям (ТЗ §20, §32).

Формирует:
  docs/architecture/er-diagram.md      — Mermaid erDiagram (общая схема + по доменам);
  docs/architecture/data-dictionary.md — словарь данных: таблица → назначение (§ТЗ), все колонки.

Типы колонок компилируются под диалект MySQL 8 (production, ADR-005). Описания колонок —
вручную, по докстрингам/комментариям моделей (`COLUMN_DOCS`, `COMMON_DOCS`), поэтому при
добавлении колонки в модель нужно дополнить словарь ниже (генератор напомнит пометкой «⚠ нет описания»).

Запуск (из apps/api, чтобы подхватить .venv и пакеты монорепозитория):

    cd apps/api && APP_ENV=test DATABASE_URL=sqlite+aiosqlite:///:memory: REDIS_URL= \
        .venv/bin/python ../../docs/architecture/tools/gen_data_dictionary.py
"""

from __future__ import annotations

import sys
from datetime import UTC, datetime
from pathlib import Path

HERE = Path(__file__).resolve()
ROOT = HERE.parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))

from sqlalchemy import Table  # noqa: E402
from sqlalchemy.dialects import mysql  # noqa: E402

from app import models  # noqa: E402,F401
from app.core import states as st  # noqa: E402
from app.core.db import Base  # noqa: E402
from app.models import exam as exam_models  # noqa: E402

OUT_DIR = HERE.parents[1]

# --------------------------------------------------------------------------- домены и назначение таблиц
DOMAINS: dict[str, tuple[str, str]] = {
    "auth": ("Организации, пользователи, роли", "app/models/auth.py"),
    "exam": ("Курсы, вопросы, экзамены, сессии, ответы, идентификация", "app/models/exam.py"),
    "proctoring": ("События, инциденты, review, evidence, риск, апелляции", "app/models/proctoring.py"),
    "admin": ("AI-модели/профили, политики, интеграции, аудит, уведомления", "app/models/admin.py"),
}

TABLE_INFO: dict[str, tuple[str, str, str]] = {
    # table: (domain, назначение, ссылки на ТЗ)
    "organizations": ("auth", "Организация = tenant. Все объектные данные изолированы по organization_id (ADR-018)", "§4, §10, §20, §21"),
    "departments": ("auth", "Подразделения организации (иерархия через parent_id)", "§10, §20"),
    "groups": ("auth", "Учебные группы; синхронизируются из Platonus/LDAP/LMS", "§10, §19, §20"),
    "group_members": ("auth", "Членство пользователей в группах", "§10, §20"),
    "users": ("auth", "Пользователи всех ролей; локальные (Argon2id) и внешние (LDAP/OIDC/SAML/Platonus) учётные записи", "§4, §7, §12, §20, §22, §27"),
    "roles": ("auth", "Роли RBAC (student, teacher, proctor, admin, committee, super_admin)", "§4, §20"),
    "permissions": ("auth", "Атомарные права вида `domain:action` (`app/core/rbac.py`)", "§4, §20"),
    "role_permissions": ("auth", "Связь роль → permissions (заполняется bootstrap из ROLE_PERMISSIONS)", "§4, §20"),
    "user_roles": ("auth", "Назначение ролей пользователям (с аудитом: granted_by/granted_at)", "§4, §20"),
    "refresh_tokens": ("auth", "Refresh-токены с ротацией и family_id для обнаружения повторного использования (ADR-011)", "§22"),
    "courses": ("exam", "Курсы/дисциплины преподавателя (могут импортироваться из Platonus)", "§8, §19, §20"),
    "question_banks": ("exam", "Банки вопросов преподавателя", "§8, §11, §20"),
    "questions": ("exam", "Вопросы всех типов ТЗ §11; конфигурация зависит от типа", "§8, §11, §20"),
    "answer_options": ("exam", "Варианты ответа для choice/true-false/matching", "§11, §20"),
    "exams": ("exam", "Экзамен: окно, длительность, попытки, рандомизация, режим прокторинга, политика, требования к браузеру", "§5, §8, §11, §14, §20, §23"),
    "exam_sections": ("exam", "Секции экзамена; random selection N из банка", "§11, §20"),
    "exam_section_questions": ("exam", "Вопросы секции с порядком и баллами", "§11, §20"),
    "exam_assignments": ("exam", "Назначения экзамена студенту или группе, индивидуальные окна и accommodations", "§8, §20, §27"),
    "exam_sessions": ("exam", "Экзаменационная сессия (попытка): lifecycle §35, snapshot политики/профиля/версий моделей (ADR-014), offline-учёт, результат и риск", "§11, §12, §20, §22, §23, §35"),
    "student_answers": ("exam", "Текущий ответ студента на вопрос в сессии (версионируется)", "§11, §20"),
    "answer_revisions": ("exam", "История изменений ответа: версия, client/server timestamp, идемпотентный ключ", "§11, §20, §23"),
    "identity_checks": ("exam", "Результаты face verification / liveness / периодической проверки", "§12, §20"),
    "proctoring_events": ("proctoring", "Нормализованные события прокторинга (клиентские AI/browser/sensor, серверные, ручные)", "§13, §14, §20, §23, §34"),
    "incidents": ("proctoring", "Инцидент = группа близких событий одной family; lifecycle §35; объяснимые factors", "§9, §15, §16, §20, §35"),
    "incident_events": ("proctoring", "Связь инцидент ↔ события (M:N)", "§15, §20"),
    "incident_reviews": ("proctoring", "Append-only история решений review (исходная запись не изменяется)", "§9, §20, §28"),
    "media_files": ("proctoring", "Метаданные объектов MinIO: evidence-клипы, identity capture, экспорт, файлы ответов (ADR-017)", "§16, §20, §21"),
    "risk_snapshots": ("proctoring", "Временной ряд session risk (точки таймлайна с объяснением)", "§15, §20"),
    "session_risk": ("proctoring", "Агрегированный текущий/пиковый риск сессии (1:1 с exam_sessions)", "§15, §20, §27"),
    "session_messages": ("proctoring", "Сообщения проктора студенту (нейтральные формулировки)", "§9, §18, §27"),
    "appeals": ("proctoring", "Апелляции студентов по инциденту или результату", "§4, §7, §20, §35"),
    "ai_models": ("admin", "Реестр клиентских AI-моделей (model card: назначение, runtime, ограничения)", "§10, §13, §20, §32"),
    "ai_model_versions": ("admin", "Версии моделей: артефакт, SHA-256, метрики §37, пороги, поддерживаемые backends (ADR-007)", "§10, §20, §22, §37"),
    "ai_profiles": ("admin", "Версионированные профили чувствительности Risk Engine (Low/Balanced/Strict/Custom)", "§10, §15, §20, §27"),
    "proctoring_policies": ("admin", "Глобальные/шаблонные/организационные политики прокторинга", "§10, §12, §14, §16, §20, §23"),
    "system_settings": ("admin", "Настройки key/value (глобальные и по организации)", "§10, §20"),
    "integration_connections": ("admin", "Подключения внешних систем через adapter layer (ADR-008)", "§10, §19, §20"),
    "sync_jobs": ("admin", "Задания синхронизации (Celery) с идемпотентным ключом и статистикой", "§17, §19, §20"),
    "audit_logs": ("admin", "Неизменяемый журнал действий с hash-chain (ADR-010)", "§4, §20, §22, §28"),
    "notifications": ("admin", "Очередь уведомлений email/SMS/internal", "§17, §19, §20"),
    "localization_strings": ("admin", "Переопределение строк интерфейса по организации и локали", "§10, §27"),
    "consent_records": ("admin", "Зафиксированные согласия/уведомления о политике обработки данных", "§7, §12, §22"),
    "retention_rules": ("admin", "Retention policy для evidence, identity capture, экспортов, аудита, событий, уведомлений", "§10, §16, §21, §28"),
}

# --------------------------------------------------------------------------- описания колонок
COMMON_DOCS: dict[str, str] = {
    "id": "Первичный ключ — UUID v4, CHAR(36) (ADR-009)",
    "organization_id": "Организация (tenant); граница изоляции данных (ADR-018)",
    "created_at": "Время создания, UTC",
    "updated_at": "Время последнего изменения, UTC",
    "created_by": "Пользователь-инициатор (`users.id`, логическая ссылка без FK)",
    "updated_by": "Кто последним изменил (`users.id`, логическая ссылка)",
    "external_id": "Идентификатор во внешней системе (Platonus/LDAP/LMS)",
    "is_active": "Запись активна",
    "session_id": "Экзаменационная сессия (`exam_sessions.id`)",
    "user_id": "Пользователь (`users.id`)",
    "exam_id": "Экзамен (`exams.id`)",
    "incident_id": "Инцидент (`incidents.id`)",
    "ip": "IP-адрес клиента (с учётом X-Forwarded-For от доверенного прокси)",
    "user_agent": "User-Agent клиента (обрезается до 512 символов)",
    "name": "Название",
    "description": "Описание",
    "title": "Заголовок",
    "locale": "Локаль интерфейса: ru | kk | en",
    "department_id": "Подразделение (`departments.id`)",
    "course_id": "Курс (`courses.id`)",
    "owner_id": "Владелец записи (`users.id`)",
    "question_id": "Вопрос (`questions.id`)",
    "group_id": "Группа (`groups.id`)",
    "role_id": "Роль (`roles.id`)",
    "permission_id": "Право (`permissions.id`)",
    "order_index": "Порядок отображения",
    "version": "Версия записи",
    "status": "Статус",
    "started_at": "Начало, UTC",
    "ended_at": "Окончание, UTC",
    "confidence": "Уверенность детектора/модели, 0..1",
    "quality_score": "Качество кадра/сигнала, 0..1 (низкое качество снижает confidence, а не повышает риск — §15)",
    "model_version": "Версия AI-модели, выдавшей результат (§12, §13)",
    "profile_version": "Версия AI-профиля (например `balanced-1.0.0`)",
    "rule_version": "Версия правил Risk Engine (`profiles.json.rule_version`, например `rules-1.0.0`)",
    "technical_score": "Технический риск (CAMERA_LOST, NETWORK_LOST…), отделён от academic (§15)",
    "level": "Уровень риска: low | medium | high",
    "payload": "Дополнительные данные (JSON)",
    "meta": "Дополнительные метаданные (JSON)",
    "is_archived": "Архивная запись (скрыта из списков)",
    "code": "Код",
    "config": "Конфигурация (JSON)",
    "error": "Текст последней ошибки",
    "attempts": "Число попыток",
}

COLUMN_DOCS: dict[str, str] = {
    # organizations
    "organizations.slug": "Уникальный slug; используется при входе (multi-tenant) и в URL",
    "organizations.locale_default": "Язык интерфейса по умолчанию для организации",
    "organizations.timezone": "Часовой пояс отображения (хранение — всегда UTC)",
    "organizations.branding": "SaaS white-label: product_name, логотип, цвета (§10)",
    "organizations.limits": "Системные лимиты tenant (например concurrent sessions) — управляет Super Admin (§4)",
    "organizations.settings": "Прочие настройки организации (JSON)",
    # departments / groups
    "departments.parent_id": "Родительское подразделение (иерархия)",
    "groups.code": "Код группы, уникален в организации",
    "groups.source": "Источник записи: local | platonus | ldap | lms",
    "group_members.joined_at": "Дата включения в группу, UTC",
    # users
    "users.email": "Email; уникален в пределах организации (одинаковый email в разных организациях требует slug при входе)",
    "users.username": "Логин — альтернатива email",
    "users.full_name": "ФИО",
    "users.password_hash": "Argon2id-хэш пароля (§22); NULL для SSO/LDAP-учёток",
    "users.auth_provider": "Провайдер аутентификации: local | ldap | oidc | saml | platonus",
    "users.external_id": "Subject / DN / ID пользователя во внешнем IdP или Platonus",
    "users.student_id": "Номер зачётки / ID студента в Platonus",
    "users.is_active": "Учётная запись активна; деактивированные не могут войти, их токены отклоняются",
    "users.mfa_enabled": "TOTP MFA включён (обязателен для admin/super_admin при MFA_REQUIRED_FOR_ADMIN, §22)",
    "users.mfa_secret": "Секрет TOTP (base32); чувствительное поле, не выводится в API",
    "users.mfa_recovery_hashes": "SHA-256 хэши одноразовых recovery-кодов",
    "users.reference_photo_media_id": "Эталонное фото для face verification (`media_files.id`, §12)",
    "users.biometric_consent_at": "Время согласия на обработку биометрии (§12, §22)",
    "users.accommodations": "Особые условия: отключаемые gaze/behavior-правила, доп. время (§27)",
    "users.failed_logins": "Неудачные входы подряд; после 8 — блокировка на 15 минут (`services/auth.py`)",
    "users.locked_until": "Учётная запись заблокирована до указанного времени",
    "users.last_login_at": "Последний успешный вход",
    "users.password_changed_at": "Последняя смена пароля (при смене все refresh-токены отзываются)",
    "users.attributes": "Произвольные атрибуты из внешних систем (JSON)",
    # roles / permissions
    "roles.code": "Код роли: student | teacher | proctor | admin | committee | super_admin",
    "roles.name": "Название роли (ru)",
    "roles.is_system": "Системная роль — не удаляется",
    "permissions.code": "Код права `domain:action` (перечень — `Perm` в `app/core/rbac.py`)",
    "user_roles.granted_by": "Кто назначил роль (`users.id`)",
    "user_roles.granted_at": "Когда назначена роль",
    # refresh tokens
    "refresh_tokens.family_id": "Семейство токенов одной цепочки ротации; при повторном использовании отозванного токена отзывается всё семейство",
    "refresh_tokens.token_hash": "SHA-256 сырого refresh token (сам токен не хранится)",
    "refresh_tokens.expires_at": "Срок действия (REFRESH_TOKEN_DAYS, по умолчанию 7 дней)",
    "refresh_tokens.revoked_at": "Момент отзыва: ротация, logout, смена пароля или reuse detection",
    "refresh_tokens.replaced_by_id": "Токен, выданный при ротации вместо этого",
    "refresh_tokens.mfa_passed": "В цепочке пройдена MFA; наследуется в новый access token при refresh",
    # courses / banks / questions
    "courses.code": "Код курса, уникален в организации",
    "courses.external_id": "ID дисциплины в Platonus",
    "question_banks.categories": "Список категорий вопросов банка (JSON)",
    "questions.bank_id": "Банк вопросов (`question_banks.id`)",
    "questions.question_type": "Тип вопроса `QuestionType` (§11)",
    "questions.text": "Текст вопроса",
    "questions.explanation": "Пояснение к правильному ответу",
    "questions.category": "Категория (§8)",
    "questions.tags": "Теги (JSON-массив)",
    "questions.difficulty": "Сложность 1..5",
    "questions.default_points": "Баллы по умолчанию",
    "questions.config": "Конфигурация по типу: numeric {answer, tolerance}; short_text {accepted_answers, case_sensitive}; matching {pairs:[{left,right}]}; ordering {items} (правильный порядок = порядок items); fill_in_the_blank {blanks:[{key, accepted}]}; file_upload {allowed_extensions, max_size_mb}; essay {min_words}",
    "questions.media_file_id": "Вложение вопроса с изображением/файлом (`media_files.id`)",
    "questions.media_url": "URL вложения (альтернатива media_file_id)",
    "questions.version": "Версия вопроса; увеличивается при правке",
    "questions.stats": "Качество вопроса: p-value, discrimination (§8)",
    "answer_options.text": "Текст варианта",
    "answer_options.is_correct": "Правильный вариант (не отдаётся студенту)",
    "answer_options.match_key": "Ключ пары для matching",
    "answer_options.payload": "Дополнительные данные варианта (изображение и т.п.)",
    # exams
    "exams.instructions": "Инструкции студенту",
    "exams.rules_text": "Правила экзамена, показываются перед стартом (§7)",
    "exams.status": "DRAFT | PUBLISHED | ARCHIVED (`states.json.exam`)",
    "exams.window_start": "Начало окна доступности",
    "exams.window_end": "Конец окна доступности",
    "exams.duration_minutes": "Длительность попытки; серверный дедлайн = start + duration + extra_time",
    "exams.max_attempts": "Максимум попыток",
    "exams.shuffle_questions": "Random order вопросов (§11)",
    "exams.shuffle_options": "Random order вариантов ответа (§11)",
    "exams.pass_score_percent": "Порог зачёта, %",
    "exams.proctoring_mode": "MANUAL | HYBRID | FULL_AI | RECORDED_REVIEW (§5)",
    "exams.policy_id": "Политика прокторинга (`proctoring_policies.id`); копируется в snapshot сессии",
    "exams.ai_profile_id": "Профиль чувствительности Risk Engine (`ai_profiles.id`)",
    "exams.detectors": "Переопределение набора детекторов для экзамена (§8)",
    "exams.allowed_materials": "Разрешённые материалы (§8)",
    "exams.allowed_urls": "Разрешённые URL (§8)",
    "exams.results_visibility": "Когда студент видит результат: immediately | after_review | after_window | hidden (§7)",
    "exams.appeals_enabled": "Разрешена подача апелляций (§7)",
    "exams.appeal_window_hours": "Окно подачи апелляции после публикации результата, часов",
    "exams.offline_policy": "Поведение при длительном offline: continue | pause | terminate (§23)",
    "exams.offline_grace_seconds": "Допустимая длительность offline до применения offline_policy",
    "exams.require_identity": "Требуется идентификация перед стартом (§12)",
    "exams.require_screen_share": "Требуется screen sharing (§7)",
    "exams.require_fullscreen": "Требуется fullscreen (§14)",
    "exams.require_camera": "Требуется камера",
    "exams.require_mic": "Требуется микрофон",
    "exams.block_copy_paste": "Фиксировать COPY_PASTE как событие (§14)",
    "exams.lockdown_level": "web | seb — уровень lockdown (SEB — будущая версия, §14)",
    "exams.external_id": "ID экзамена в Platonus/LMS",
    "exams.version": "Версия экзамена",
    "exams.published_at": "Момент публикации",
    "exam_sections.bank_id": "Банк — источник вопросов секции",
    "exam_sections.random_count": "Random selection: сколько вопросов выбрать из секции (NULL = все)",
    "exam_sections.shuffle_questions": "Переопределение shuffle для секции (NULL = как в экзамене)",
    "exam_sections.points_override": "Баллы за каждый вопрос секции (переопределяет default_points)",
    "exam_section_questions.section_id": "Секция (`exam_sections.id`)",
    "exam_section_questions.points": "Баллы за вопрос в секции (NULL = default_points)",
    # assignments
    "exam_assignments.user_id": "Студент (NULL при назначении группе)",
    "exam_assignments.group_id": "Группа (NULL при индивидуальном назначении)",
    "exam_assignments.assigned_by": "Кто назначил (`users.id`)",
    "exam_assignments.window_start": "Индивидуальное окно (переопределяет окно экзамена)",
    "exam_assignments.window_end": "Индивидуальное окно (переопределяет окно экзамена)",
    "exam_assignments.max_attempts": "Индивидуальный лимит попыток",
    "exam_assignments.extra_time_minutes": "Дополнительное время (accommodations, §27)",
    "exam_assignments.accommodations": "Особые условия: disabled_detectors и т.п. (§27)",
    "exam_assignments.proctor_ids": "Назначенные прокторы (`users.id[]`)",
    # sessions
    "exam_sessions.assignment_id": "Назначение, по которому создана сессия",
    "exam_sessions.attempt_no": "Номер попытки; уникален для пары exam+user",
    "exam_sessions.status": "Состояние lifecycle §35 (`states.json.session`)",
    "exam_sessions.proctoring_mode": "Режим прокторинга, зафиксированный на момент старта",
    "exam_sessions.started_at": "Фактический старт (переход в IN_PROGRESS)",
    "exam_sessions.deadline_at": "Серверный дедлайн — источник истины для таймера (§11, §23)",
    "exam_sessions.submitted_at": "Момент отправки (SUBMITTING)",
    "exam_sessions.completed_at": "Момент завершения (COMPLETED)",
    "exam_sessions.terminated_at": "Момент принудительного завершения (TERMINATED)",
    "exam_sessions.terminated_by": "Кто завершил: проктор/система (`users.id` или NULL)",
    "exam_sessions.termination_reason": "Причина завершения",
    "exam_sessions.question_order": "Snapshot выбранных вопросов и порядка `[{question_id, section_id, points, position}]`; детерминирован по session.id (`services/randomization.py`)",
    "exam_sessions.option_orders": "Snapshot порядка вариантов по вопросу `{question_id: [...]}`",
    "exam_sessions.policy_snapshot": "Копия политики прокторинга на момент старта (§22, ADR-014)",
    "exam_sessions.ai_profile_snapshot": "Копия AI-профиля (веса/пороги) на момент старта (ADR-014)",
    "exam_sessions.model_versions": "Версии клиентских AI-моделей `{code: version}` (§22, ADR-014)",
    "exam_sessions.policy_version": "Версия политики на момент старта",
    "exam_sessions.ai_profile_version": "Версия AI-профиля на момент старта",
    "exam_sessions.consent_version": "Версия privacy notice, принятая студентом (§7)",
    "exam_sessions.consent_accepted_at": "Момент принятия privacy notice",
    "exam_sessions.system_check": "Результаты system check: камера, микрофон, браузер, экран, сеть, производительность, backend AI (§7)",
    "exam_sessions.identity_status": "NOT_REQUIRED | PENDING | VERIFIED | RETRY | FAILED | SKIPPED (§12)",
    "exam_sessions.sensor_status": "Последний статус сенсоров: camera, mic, screen_share, network, fullscreen, ai_backend, ai_fps, ai_fallback, quality (§9, §27)",
    "exam_sessions.last_heartbeat_at": "Последний heartbeat (интервал ~10 с; offline после 30 с, §23)",
    "exam_sessions.last_event_seq": "Последний подтверждённый sequence number событий клиента (§23)",
    "exam_sessions.offline_since": "Начало текущего offline-периода (TEMP_OFFLINE)",
    "exam_sessions.offline_seconds_total": "Суммарное время offline за сессию",
    "exam_sessions.reconnect_count": "Число переподключений",
    "exam_sessions.client_info": "Браузер, ОС, GPU/WASM backend, устройство (§13, §29)",
    "exam_sessions.score": "Набранные баллы",
    "exam_sessions.max_score": "Максимум баллов",
    "exam_sessions.grading_status": "NOT_GRADED | AUTO_GRADED | PENDING_MANUAL | GRADED",
    "exam_sessions.risk_score": "Текущий/итоговый session risk (кэш `session_risk.score`)",
    "exam_sessions.risk_level": "low | medium | high",
    "exam_sessions.extra_time_minutes": "Дополнительное время, учтённое в deadline_at",
    "exam_sessions.results_released_at": "Момент публикации результата студенту",
    # answers
    "student_answers.answer": "Текущее значение ответа (JSON; формат зависит от типа вопроса)",
    "student_answers.version": "Версия ответа; увеличивается при каждом изменении (§11)",
    "student_answers.is_final": "Ответ зафиксирован финальной отправкой; изменение — только `results:override` с аудитом (§11)",
    "student_answers.auto_score": "Автоматическая оценка",
    "student_answers.manual_score": "Ручная оценка",
    "student_answers.max_points": "Максимум баллов за вопрос в сессии",
    "student_answers.grading_status": "NOT_GRADED | AUTO_GRADED | PENDING_MANUAL | GRADED",
    "student_answers.graded_by": "Кто оценил (`users.id`)",
    "student_answers.graded_at": "Когда оценён",
    "student_answers.grader_comment": "Комментарий проверяющего",
    "student_answers.last_client_timestamp": "Время последнего изменения по часам клиента",
    "answer_revisions.answer_id": "Ответ (`student_answers.id`)",
    "answer_revisions.answer": "Значение ответа в этой версии",
    "answer_revisions.idempotency_key": "Ключ идемпотентности autosave (уникален; повтор возвращает ту же ревизию, ADR-009)",
    "answer_revisions.client_timestamp": "Время изменения по часам клиента",
    "answer_revisions.server_timestamp": "Серверное время фиксации — источник истины (§11)",
    "answer_revisions.source": "online | offline_sync | admin",
    "answer_revisions.actor_id": "Кто внёс изменение (студент или администратор при override)",
    "answer_revisions.reason": "Обоснование административного изменения после финальной отправки (§11)",
    # identity
    "identity_checks.check_type": "face_verify | liveness_passive | liveness_active | periodic",
    "identity_checks.result": "passed | failed | retry | skipped (низкое качество → retry, а не нарушение, §12)",
    "identity_checks.threshold": "Порог verification, действовавший при проверке",
    "identity_checks.challenge": "Активный challenge (blink | turn_left | look_up …) и его результат",
    "identity_checks.reference_media_id": "Эталонное фото (`media_files.id`)",
    "identity_checks.capture_media_id": "Снимок проверки (`media_files.id`)",
    "identity_checks.reason": "Причина retry/failed: low_light | low_quality | …",
    # events
    "proctoring_events.event_type": "Тип по каталогу `packages/contracts/events.json` (§34)",
    "proctoring_events.source": "client_ai | client_browser | client_sensor | server | proctor",
    "proctoring_events.detector": "Детектор-источник: face_presence, multiple_faces, phone_object, browser_guard, sensor_guard …",
    "proctoring_events.ended_at": "Окончание события (NULL = продолжается)",
    "proctoring_events.severity": "low | medium | high (по каталогу или переопределено клиентом/проктором)",
    "proctoring_events.is_technical": "Техническое событие — не участвует в academic risk (§15)",
    "proctoring_events.payload_json": "Дополнительные данные детектора (bbox, yaw/pitch/roll, уровень громкости …)",
    "proctoring_events.incident_id": "Инцидент, в который объединено событие (NULL — не сгруппировано)",
    "proctoring_events.client_event_id": "UUID события на клиенте — ключ идемпотентности, уникален в сессии (ADR-009)",
    "proctoring_events.sequence_no": "Sequence number offline-очереди клиента (§23)",
    "proctoring_events.client_received_offset_ms": "Обнаруженный сдвиг часов клиента относительно сервера, мс",
    "proctoring_events.created_at": "Время приёма сервером, UTC",
    "proctoring_events.created_by": "Проктор — для PROCTOR_MANUAL",
    # incidents
    "incidents.incident_type": "Основной event_type группы",
    "incidents.family": "Family событий по каталогу: face, attention, objects, audio, browser_focus, screen, input, device, network, quality, manual",
    "incidents.status": "Lifecycle §35 (`states.json.incident`)",
    "incidents.severity": "Итоговая severity (с учётом эскалации и override)",
    "incidents.base_severity": "Severity до эскалации",
    "incidents.is_technical": "Технический инцидент (все события technical)",
    "incidents.escalated": "Severity повышена из-за сочетания независимых сигналов (§15)",
    "incidents.summary": "Краткое описание для проктора",
    "incidents.factors": "Contributing signals `{event_type: count}` — объяснимость (§15, §27)",
    "incidents.risk_contribution": "Вклад инцидента в session risk",
    "incidents.max_confidence": "Максимальная confidence событий группы",
    "incidents.mean_quality": "Средняя quality событий группы",
    "incidents.created_by": "NULL = создан автоматически (AI), иначе проктор",
    "incidents.source": "auto | manual",
    "incidents.escalated_to": "teacher | committee (§9)",
    "incidents.escalated_by": "Кто эскалировал (`users.id`)",
    "incidents.escalated_at": "Когда эскалирован",
    "incidents.last_decision": "Последнее решение review",
    "incidents.last_reviewed_at": "Время последнего review",
    "incidents.evidence_expected": "Ожидается загрузка evidence-клипа с клиента",
    "incidents.group_key": "Ключ авто-группировки Risk Engine (`family:index`)",
    "incident_events.event_id": "Событие (`proctoring_events.id`)",
    "incident_reviews.reviewer_id": "Проверяющий (`users.id`)",
    "incident_reviews.reviewer_role": "Роль проверяющего на момент решения",
    "incident_reviews.decision": "CONFIRMED | REJECTED | INCONCLUSIVE | ESCALATED | RESOLVED",
    "incident_reviews.previous_status": "Статус инцидента до решения",
    "incident_reviews.new_status": "Статус инцидента после решения",
    "incident_reviews.comment": "Комментарий проверяющего",
    "incident_reviews.severity_override": "Переопределённая severity",
    # media
    "media_files.owner_id": "Владелец (студент для evidence/answer_file)",
    "media_files.media_kind": "evidence_video | evidence_audio | screen_clip | identity_capture | avatar | export | question_asset | answer_file",
    "media_files.bucket": "Bucket MinIO: evidence | exports | temp | avatars (§21)",
    "media_files.object_key": "Ключ объекта по схеме §21 `tenant/{tenant}/exam/{exam}/session/{session}/{yyyy}/{mm}/{dd}/{incident}/{media_id}.{ext}`; уникален",
    "media_files.content_type": "MIME-тип",
    "media_files.codec": "Кодек: h264 предпочтительно, fallback vp8/vp9/opus (§16)",
    "media_files.duration_ms": "Длительность клипа, мс",
    "media_files.size_bytes": "Размер, байт",
    "media_files.sha256": "SHA-256 содержимого, заявленный клиентом (§16)",
    "media_files.sha256_verified": "Хэш подтверждён сервером после загрузки (status VERIFIED)",
    "media_files.started_at": "Начало клипа (с pre-roll)",
    "media_files.ended_at": "Конец клипа (с post-roll)",
    "media_files.trigger_at": "Момент события-триггера",
    "media_files.pre_seconds": "Секунд контекста до события (5–10 по §16)",
    "media_files.post_seconds": "Секунд контекста после события",
    "media_files.status": "PENDING | UPLOADED | VERIFIED | FAILED | DELETED (`states.json.media`)",
    "media_files.encrypted_client_side": "Клип зашифрован на клиенте (encrypted ring buffer)",
    "media_files.sse": "Server-side encryption MinIO (AES256) при MINIO_SSE_ENABLED",
    "media_files.retention_until": "Дата автоматического удаления по retention rule",
    "media_files.legal_hold": "Юридическое удержание — retention не удаляет (Object Lock/WORM, §21)",
    "media_files.uploaded_at": "Момент завершения загрузки",
    "media_files.deleted_at": "Момент удаления по retention / вручную",
    "media_files.upload_attempts": "Число попыток загрузки (retry с exponential backoff, §16, §23)",
    # risk
    "risk_snapshots.at": "Момент оценки",
    "risk_snapshots.score": "Сглаженный (EMA) риск",
    "risk_snapshots.raw_score": "Мгновенный риск до сглаживания",
    "risk_snapshots.contributions": "Вклады сигналов `[{signal, s, q, w, contribution, event_ids}]`",
    "risk_snapshots.interactions": "Вклады сочетаний `[{signals, gamma, contribution}]`",
    "risk_snapshots.source": "server | client (локальный risk score клиента)",
    "session_risk.score": "Текущий сглаженный риск",
    "session_risk.peak_score": "Максимум за сессию (для завершённых — reference=peak)",
    "session_risk.academic_score": "Academic-риск (без технических событий)",
    "session_risk.top_factors": "Топ contributing signals для UI проктора (§27)",
    "session_risk.incident_counts": "Число инцидентов по статусам/типам",
    "session_risk.confirmed_incidents": "Подтверждённых инцидентов",
    "session_risk.rejected_incidents": "Отклонённых инцидентов (исключены из риска)",
    # messages / appeals
    "session_messages.sender_id": "Отправитель (`users.id`, NULL для системных)",
    "session_messages.sender_role": "Роль отправителя",
    "session_messages.kind": "warning | info | system",
    "session_messages.text": "Текст — нейтральная формулировка без обвинений (§27)",
    "session_messages.delivered_at": "Доставлено по WebSocket",
    "session_messages.read_at": "Прочитано студентом",
    "appeals.incident_id": "Оспариваемый инцидент (NULL = апелляция на результат в целом)",
    "appeals.student_id": "Студент-заявитель (`users.id`)",
    "appeals.reason": "Обоснование студента",
    "appeals.status": "SUBMITTED | UNDER_REVIEW | ACCEPTED | REJECTED (`states.json.appeal`)",
    "appeals.decision_comment": "Комментарий комиссии",
    "appeals.decided_by": "Член комиссии (`users.id`)",
    "appeals.decided_at": "Время решения",
    "appeals.attachments": "`media_id` приложенных файлов (answer_file)",
    # ai
    "ai_models.code": "Код: face_landmarker | face_embedder | object_detector | voice_activity | scene_quality",
    "ai_models.task": "face | object | audio | pose | identity",
    "ai_models.vendor": "Поставщик (Google MediaPipe, ONNX, internal)",
    "ai_models.runtime": "mediapipe | onnxruntime-web | webaudio",
    "ai_models.limitations": "Ограничения модели (model card, §32)",
    "ai_model_versions.model_id": "Модель (`ai_models.id`)",
    "ai_model_versions.version": "Строка версии; фиксируется в `exam_sessions.model_versions`",
    "ai_model_versions.artifact_url": "URL артефакта (раздаётся через `/models/{code}/{version}`)",
    "ai_model_versions.sha256": "SHA-256 артефакта",
    "ai_model_versions.size_bytes": "Размер артефакта",
    "ai_model_versions.metrics": "Precision / Recall / F1 / FPR / FNR по протоколу §37",
    "ai_model_versions.thresholds": "Пороги детектора по умолчанию",
    "ai_model_versions.supported_backends": "webgpu | wasm | cpu (ADR-004)",
    "ai_model_versions.is_active": "Версия используется новыми сессиями",
    "ai_model_versions.released_at": "Дата релиза",
    "ai_model_versions.notes": "Примечания к версии",
    "ai_profiles.organization_id": "NULL = глобальный системный шаблон из `profiles.json`",
    "ai_profiles.kind": "low | balanced | strict | custom",
    "ai_profiles.version": "Версия профиля (например `balanced-1.0.0`) — version id по §15",
    "ai_profiles.config": "weights, technical_weights, gammas, levels, window_seconds, smoothing_alpha … (см. `profiles.json`)",
    "ai_profiles.disabled_signals": "Отключённые сигналы (accommodations, §27)",
    "ai_profiles.is_default": "Профиль по умолчанию для новых экзаменов",
    "ai_profiles.created_by": "Автор версии (§15)",
    "ai_profiles.change_note": "Описание изменений версии",
    # policies
    "proctoring_policies.organization_id": "NULL = глобальный шаблон",
    "proctoring_policies.version": "Версия политики; фиксируется в `exam_sessions.policy_version`",
    "proctoring_policies.is_template": "Шаблонная политика (копируется в организацию)",
    "proctoring_policies.is_default": "Политика по умолчанию",
    "proctoring_policies.mode": "Режим прокторинга по умолчанию (§5)",
    "proctoring_policies.detectors": "Включённые детекторы `{face_presence, multiple_faces, identity_drift, head_pose, gaze_proxy, phone_object, voice_activity, multiple_speakers, scene_quality, browser_guard, sensor_guard}` (§13)",
    "proctoring_policies.thresholds": "Пороги/длительности по детекторам (face_missing_seconds, phone_confirmation_seconds …)",
    "proctoring_policies.identity": "`{face_verification, liveness: passive|active, threshold, periodic_minutes, store_biometric_template}` (§12)",
    "proctoring_policies.evidence": "`{pre_seconds, post_seconds, retention_days, screen_clips, audio}` (§16)",
    "proctoring_policies.offline": "`{policy, grace_seconds, heartbeat_seconds}` (§23)",
    "proctoring_policies.browser": "`{require_fullscreen, require_screen_share, block_copy_paste, lockdown}` (§14)",
    "proctoring_policies.privacy": "`{notice_version, live_video_allowed, screen_monitoring}` (§9, §22)",
    "proctoring_policies.ai_profile_id": "Профиль Risk Engine по умолчанию",
    "proctoring_policies.inference": "`{min_fps, max_fps, backend_preference}` (§13)",
    # settings / integrations
    "system_settings.organization_id": "NULL = глобальная настройка",
    "system_settings.key": "Ключ настройки",
    "system_settings.value": "Значение (JSON)",
    "system_settings.is_secret": "Секретное значение — скрывается в API и логах",
    "integration_connections.provider": "platonus | moodle_lti | lms_rest | ldap | oidc | saml | smtp | sms (§19)",
    "integration_connections.config": "Несекретная конфигурация адаптера (URL, realm, mapping полей)",
    "integration_connections.secret_ref": "Ссылка на секрет (Vault / Kubernetes Secret / env); сам секрет в БД не хранится (§22)",
    "integration_connections.is_enabled": "Подключение включено",
    "integration_connections.status": "ok | error | unknown",
    "integration_connections.status_message": "Последнее сообщение проверки/синхронизации",
    "integration_connections.last_sync_at": "Последняя успешная синхронизация",
    "integration_connections.schedule_cron": "Cron-расписание автоматической синхронизации",
    "sync_jobs.connection_id": "Подключение (`integration_connections.id`)",
    "sync_jobs.job_type": "platonus.students | platonus.results | ldap.users | …",
    "sync_jobs.status": "queued | running | done | failed",
    "sync_jobs.celery_task_id": "ID задачи Celery",
    "sync_jobs.idempotency_key": "Ключ идемпотентности запуска (уникален, §17)",
    "sync_jobs.requested_by": "Кто запустил (`users.id`)",
    "sync_jobs.finished_at": "Завершение",
    "sync_jobs.stats": "created / updated / skipped / errors",
    # audit
    "audit_logs.seq": "Автоинкрементный порядковый номер (PK); задаёт порядок цепочки",
    "audit_logs.actor_id": "Кто выполнил действие (`users.id`; NULL — система)",
    "audit_logs.actor_role": "Роль актора на момент действия",
    "audit_logs.action": "Действие `domain.action` (auth.login, incident.review, media.download …)",
    "audit_logs.object_type": "Тип объекта (user, session, incident, media …)",
    "audit_logs.object_id": "ID объекта",
    "audit_logs.old_values": "Значения до изменения (секреты/PII вычищены `scrub`)",
    "audit_logs.new_values": "Значения после изменения",
    "audit_logs.details": "Дополнительные детали",
    "audit_logs.device": "Метаданные устройства (§22)",
    "audit_logs.correlation_id": "Correlation ID HTTP-запроса (§25)",
    "audit_logs.prev_hash": "`entry_hash` предыдущей записи той же организации (hash-chain, ADR-010)",
    "audit_logs.entry_hash": "SHA-256(prev_hash + канонический JSON записи) — проверяется `verify_chain`",
    # notifications
    "notifications.channel": "email | sms | internal (§19)",
    "notifications.template": "Ключ шаблона",
    "notifications.subject": "Тема (email)",
    "notifications.body": "Текст",
    "notifications.recipient": "Email/телефон для внешних каналов",
    "notifications.status": "pending | sent | failed | read",
    "notifications.sent_at": "Отправлено",
    "notifications.read_at": "Прочитано (internal)",
    # localization / consent / retention
    "localization_strings.organization_id": "NULL = глобальное переопределение",
    "localization_strings.key": "Ключ строки интерфейса",
    "localization_strings.value": "Перевод",
    "consent_records.notice_version": "Версия privacy notice (§7)",
    "consent_records.scopes": "Области согласия: camera, mic, screen, biometric",
    "consent_records.accepted": "Согласие дано / уведомление показано",
    "retention_rules.organization_id": "NULL = глобальное правило",
    "retention_rules.target": "evidence | identity_capture | exports | audit | events | notifications",
    "retention_rules.days": "Срок хранения, дней",
    "retention_rules.keep_confirmed_incidents": "Не удалять evidence подтверждённых инцидентов",
    "retention_rules.legal_hold_days": "Срок удержания при legal hold",
    "retention_rules.min_quality": "Порог качества: evidence ниже порога можно удалять раньше",
}

# --------------------------------------------------------------------------- вспомогательные функции
_DIALECT = mysql.dialect()


def mysql_type(col) -> str:  # noqa: ANN001
    t = col.type
    try:
        s = t.compile(dialect=_DIALECT)
    except Exception:  # noqa: BLE001
        s = str(t)
    if s.upper().startswith("DATETIME"):
        s = "DATETIME(6)"
    if isinstance(t, type(Base.metadata.tables["audit_logs"].c.seq.type)) and col.table.name == "audit_logs" and col.name == "seq":
        s = "BIGINT"
    return s


def mermaid_type(col) -> str:  # noqa: ANN001
    s = mysql_type(col).upper()
    if col.name == "id" or (col.foreign_keys and s.startswith("VARCHAR(36)")):
        return "uuid"
    if s.startswith("VARCHAR(36)"):
        return "uuid"
    if s.startswith("VARCHAR") or s.startswith("CHAR"):
        return "string"
    if s.startswith("TEXT"):
        return "text"
    if s.startswith("JSON"):
        return "json"
    if s.startswith("DATETIME"):
        return "datetime"
    if s.startswith("FLOAT") or s.startswith("DOUBLE"):
        return "float"
    if s.startswith("BIGINT"):
        return "bigint"
    if s.startswith("INT") or s.startswith("INTEGER"):
        return "int"
    if s.startswith("BOOL") or s.startswith("TINYINT"):
        return "bool"
    return "string"


def key_marks(col) -> list[str]:  # noqa: ANN001
    marks: list[str] = []
    if col.primary_key:
        marks.append("PK")
    if col.foreign_keys:
        marks.append("FK")
    if col.unique:
        marks.append("UK")
    return marks


def fk_target(col) -> str | None:  # noqa: ANN001
    for fk in col.foreign_keys:
        return f"{fk.column.table.name}.{fk.column.name} (ON DELETE {fk.ondelete or 'NO ACTION'})"
    return None


def default_repr(col) -> str:  # noqa: ANN001
    d = col.default
    if d is None:
        return ""
    if getattr(d, "is_scalar", False):
        v = d.arg
        if hasattr(v, "value"):
            v = v.value
        return f"`{v}`"
    if getattr(d, "is_callable", False):
        name = getattr(d.arg, "__name__", "")
        if name == "new_id":
            return "uuid4()"
        return "utcnow()"
    return ""


def doc_for(table: str, col: str) -> str:
    return COLUMN_DOCS.get(f"{table}.{col}") or COMMON_DOCS.get(col) or "⚠ нет описания"


def model_for(table: Table):  # noqa: ANN201
    for mapper in Base.registry.mappers:
        if mapper.local_table is table:
            return mapper.class_
    return None


def unique_sets(table: Table) -> list[tuple[str, list[str]]]:
    out = []
    for c in table.constraints:
        if c.__class__.__name__ == "UniqueConstraint":
            out.append((c.name or "", [col.name for col in c.columns]))
    return out


def index_sets(table: Table) -> list[tuple[str, list[str], bool]]:
    return [(ix.name or "", [c.name for c in ix.columns], bool(ix.unique)) for ix in table.indexes]


# --------------------------------------------------------------------------- Mermaid ER
def er_entity(table: Table, *, keys_only: bool) -> list[str]:
    lines = [f"    {table.name} {{"]
    ordered = sorted(table.columns, key=lambda c: (0 if c.primary_key else 1 if c.foreign_keys else 2))
    for col in ordered:
        marks = key_marks(col)
        if keys_only and not marks:
            continue
        mark = " ".join(m for m in marks if m in ("PK", "FK", "UK"))
        lines.append(f"        {mermaid_type(col)} {col.name}{(' ' + mark) if mark else ''}")
    lines.append("    }")
    return lines


def er_relations(tables: list[Table], *, only_within: set[str] | None = None) -> list[str]:
    lines: list[str] = []
    seen: set[tuple[str, str, str]] = set()
    for t in tables:
        for col in t.columns:
            for fk in col.foreign_keys:
                parent = fk.column.table.name
                if only_within is not None and parent not in only_within and t.name not in only_within:
                    continue
                key = (parent, t.name, col.name)
                if key in seen:
                    continue
                seen.add(key)
                left = "|o" if col.nullable else "||"
                right = "o|" if col.unique else "o{"
                lines.append(f'    {parent} {left}--{right} {t.name} : "{col.name}"')
    return lines


def render_er() -> str:
    tables = list(Base.metadata.sorted_tables)
    by_domain: dict[str, list[Table]] = {d: [] for d in DOMAINS}
    for t in tables:
        by_domain[TABLE_INFO[t.name][0]].append(t)
    now = datetime.now(UTC).strftime("%Y-%m-%d")
    out: list[str] = []
    out.append("# ER-диаграмма (ТЗ §20, §32)\n")
    out.append(f"> Сгенерировано `docs/architecture/tools/gen_data_dictionary.py` по SQLAlchemy-моделям `apps/api/app/models/*.py` ({now}). Не редактировать вручную — перегенерировать.\n")
    out.append(f"Всего таблиц: **{len(tables)}**. Полное описание колонок — в [data-dictionary.md](data-dictionary.md). Идентификаторы — UUID `CHAR(36)` (ADR-009), timestamps — `DATETIME(6)` UTC. Бинарные evidence хранятся в MinIO, в MySQL — только метаданные и хэши (ADR-005).\n")
    out.append("## Общая схема (ключи и связи)\n")
    out.append("Показаны только PK/FK/UK-атрибуты; кардинальность: `||` — обязательная ссылка, `|o` — nullable FK, `o|` — уникальная (1:1).\n")
    out.append("```mermaid")
    out.append("erDiagram")
    for t in tables:
        out.extend(er_entity(t, keys_only=True))
    out.extend(er_relations(tables))
    out.append("```\n")
    for domain, (title, module) in DOMAINS.items():
        names = {t.name for t in by_domain[domain]}
        out.append(f"## Домен «{title}» (`{module}`)\n")
        out.append("Таблицы: " + ", ".join(f"`{t.name}`" for t in by_domain[domain]) + ".\n")
        out.append("```mermaid")
        out.append("erDiagram")
        for t in by_domain[domain]:
            out.extend(er_entity(t, keys_only=False))
        # внешние сущности, на которые ссылается домен
        external: set[str] = set()
        for t in by_domain[domain]:
            for col in t.columns:
                for fk in col.foreign_keys:
                    if fk.column.table.name not in names:
                        external.add(fk.column.table.name)
        for name in sorted(external):
            out.append(f"    {name} {{")
            out.append("        uuid id PK")
            out.append("    }")
        out.extend(er_relations(by_domain[domain], only_within=names | external))
        out.append("```\n")
    out.append("## Логические ссылки без FK\n")
    out.append("Ряд колонок `CHAR(36)` ссылаются на другие таблицы логически (без ограничения FK — чтобы удаление пользователя/медиа не блокировалось и не каскадировалось на историю): "
               "`*.created_by`, `*.updated_by`, `users.reference_photo_media_id`, `questions.media_file_id`, `identity_checks.reference_media_id/capture_media_id`, "
               "`exam_sessions.terminated_by`, `exam_assignments.assigned_by`, `answer_revisions.actor_id`, `incidents.escalated_by`, `session_messages.sender_id`, "
               "`appeals.decided_by`, `audit_logs.actor_id/organization_id`, `refresh_tokens.replaced_by_id`, `media_files.owner_id`.\n")
    return "\n".join(out)


# --------------------------------------------------------------------------- Data dictionary
def enum_section() -> list[str]:
    out = ["## Перечисления\n", "Все перечисления хранятся как `VARCHAR` (`native_enum=False`), чтобы миграции не зависели от MySQL ENUM.\n"]
    enums = [
        ("SessionStatus", st.SessionStatus, "exam_sessions.status (§35)"),
        ("IncidentStatus", st.IncidentStatus, "incidents.status (§35)"),
        ("ExamStatus", st.ExamStatus, "exams.status"),
        ("AppealStatus", st.AppealStatus, "appeals.status"),
        ("MediaStatus", st.MediaStatus, "media_files.status"),
        ("ProctoringMode", st.ProctoringMode, "exams.proctoring_mode, exam_sessions.proctoring_mode (§5)"),
        ("QuestionType", exam_models.QuestionType, "questions.question_type (§11)"),
        ("ResultsVisibility", exam_models.ResultsVisibility, "exams.results_visibility (§7)"),
        ("OfflinePolicy", exam_models.OfflinePolicy, "exams.offline_policy (§23)"),
        ("GradingStatus", exam_models.GradingStatus, "exam_sessions.grading_status, student_answers.grading_status"),
        ("IdentityStatus", exam_models.IdentityStatus, "exam_sessions.identity_status (§12)"),
    ]
    out.append("| Перечисление | Значения | Где используется |")
    out.append("|---|---|---|")
    for name, enum, where in enums:
        out.append(f"| `{name}` | {', '.join('`' + e.value + '`' for e in enum)} | {where} |")
    out.append("")
    return out


def render_dictionary() -> str:
    tables = list(Base.metadata.sorted_tables)
    now = datetime.now(UTC).strftime("%Y-%m-%d")
    out: list[str] = []
    out.append("# Словарь данных (ТЗ §20, §32)\n")
    out.append(f"> Сгенерировано `docs/architecture/tools/gen_data_dictionary.py` по SQLAlchemy-моделям ({now}); описания колонок — из докстрингов/комментариев моделей. Не редактировать вручную.\n")
    out.append("## Соглашения\n")
    out.append("- СУБД: MySQL 8.x (production), SQLite in-memory — только unit-тесты (ADR-005). Типы ниже — в компиляции под MySQL.")
    out.append("- Первичные ключи — UUID v4 в `CHAR(36)`/`VARCHAR(36)` (`IdMixin`), кроме `audit_logs.seq` (BIGINT AUTO_INCREMENT) (ADR-009).")
    out.append("- Все timestamps — `DATETIME(6)` в UTC (`UTCDateTime`); сервер — источник истины времени (§11, §17).")
    out.append("- JSON-колонки — `JSON` MySQL; перечисления — `VARCHAR` (без native ENUM).")
    out.append("- Имена ограничений — по конвенции `app/core/db.py::NAMING` (`ix_`, `uq_`, `ck_`, `fk_`, `pk_`).")
    out.append("- Все объектные таблицы имеют `organization_id` (кроме справочников RBAC и дочерних таблиц, изолируемых через родителя) — многоарендность (ADR-018).\n")
    out.append("## Сводка таблиц\n")
    out.append("| Таблица | Домен | Назначение | ТЗ |")
    out.append("|---|---|---|---|")
    for t in tables:
        domain, purpose, spec = TABLE_INFO[t.name]
        out.append(f"| [`{t.name}`](#{t.name}) | {domain} | {purpose} | {spec} |")
    out.append("")
    missing_groups = {name: [name for name in [] ] for name in []}
    spec_groups = [
        ("users, roles, permissions, user_roles", ["users", "roles", "permissions", "user_roles", "role_permissions", "refresh_tokens"]),
        ("organizations, departments, groups", ["organizations", "departments", "groups", "group_members"]),
        ("courses", ["courses"]),
        ("question_banks, questions, answer_options", ["question_banks", "questions", "answer_options"]),
        ("exams, exam_sections, exam_assignments", ["exams", "exam_sections", "exam_section_questions", "exam_assignments"]),
        ("exam_sessions", ["exam_sessions"]),
        ("student_answers, answer_revisions", ["student_answers", "answer_revisions"]),
        ("identity_checks", ["identity_checks"]),
        ("proctoring_events", ["proctoring_events"]),
        ("incidents, incident_events", ["incidents", "incident_events"]),
        ("media_files", ["media_files"]),
        ("incident_reviews", ["incident_reviews"]),
        ("risk_snapshots, session_risk", ["risk_snapshots", "session_risk"]),
        ("ai_models, ai_model_versions, ai_profiles", ["ai_models", "ai_model_versions", "ai_profiles"]),
        ("proctoring_policies, system_settings", ["proctoring_policies", "system_settings"]),
        ("integration_connections, sync_jobs", ["integration_connections", "sync_jobs"]),
        ("audit_logs", ["audit_logs"]),
        ("appeals", ["appeals"]),
        ("notifications", ["notifications"]),
        ("— (дополнительно к §20)", ["session_messages", "localization_strings", "consent_records", "retention_rules"]),
    ]
    _ = missing_groups
    out.append("## Соответствие группам таблиц ТЗ §20\n")
    out.append("| Группа по ТЗ §20 | Таблицы в коде |")
    out.append("|---|---|")
    for group, names in spec_groups:
        out.append(f"| {group} | {', '.join('`' + n + '`' for n in names)} |")
    out.append("")
    out.append("Минимальные поля `proctoring_events` по §20 (`id, session_id, event_type, source, started_at, ended_at, confidence, quality_score, severity, model_version, payload_json, incident_id, created_at`) присутствуют полностью; добавлены `client_event_id`, `sequence_no`, `is_technical`, `detector`, `client_received_offset_ms`, `created_by`, `organization_id` (§13, §23).\n")
    out.extend(enum_section())
    out.append("## Таблицы\n")
    for t in tables:
        domain, purpose, spec = TABLE_INFO[t.name]
        cls = model_for(t)
        out.append(f"### {t.name}\n")
        out.append(f"**Назначение:** {purpose}. **ТЗ:** {spec}. **Модель:** `{cls.__name__ if cls else '—'}` (`{DOMAINS[domain][1]}`).")
        if cls and cls.__doc__:
            out.append(f"\n> {cls.__doc__.strip().splitlines()[0]}")
        out.append("")
        out.append("| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |")
        out.append("|---|---|---|---|---|---|")
        for col in t.columns:
            marks = key_marks(col)
            if col.index and "PK" not in marks and "UK" not in marks:
                marks.append("IX")
            fk = fk_target(col)
            key_txt = ", ".join(marks)
            if fk:
                key_txt += f" → `{fk}`"
            out.append(
                f"| `{col.name}` | `{mysql_type(col)}` | {'да' if col.nullable else 'нет'} | {key_txt} | {default_repr(col)} | {doc_for(t.name, col.name)} |"
            )
        uniques = unique_sets(t)
        indexes = index_sets(t)
        extras: list[str] = []
        for name, cols in uniques:
            extras.append(f"- UNIQUE `{name}` ({', '.join(cols)})")
        for name, cols, uniq in indexes:
            if len(cols) > 1 or uniq:
                extras.append(f"- {'UNIQUE ' if uniq else ''}INDEX `{name}` ({', '.join(cols)})")
        if extras:
            out.append("")
            out.append("Ограничения и составные индексы:")
            out.extend(extras)
        out.append("")
    return "\n".join(out)


def main() -> None:
    tables = list(Base.metadata.sorted_tables)
    unknown = [t.name for t in tables if t.name not in TABLE_INFO]
    if unknown:
        raise SystemExit(f"Нет описания для таблиц: {unknown} — дополните TABLE_INFO")
    missing = [f"{t.name}.{c.name}" for t in tables for c in t.columns if doc_for(t.name, c.name).startswith("⚠")]
    er = OUT_DIR / "er-diagram.md"
    dd = OUT_DIR / "data-dictionary.md"
    er.write_text(render_er(), encoding="utf-8")
    dd.write_text(render_dictionary(), encoding="utf-8")
    print(f"Таблиц: {len(tables)}; колонок: {sum(len(t.columns) for t in tables)}")
    print(f"Записано: {er}\nЗаписано: {dd}")
    if missing:
        print(f"⚠ Колонки без описания ({len(missing)}): {', '.join(missing)}")


if __name__ == "__main__":
    main()
