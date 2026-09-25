# Матрица RBAC — роли × permissions (ТЗ §4, §22; `apps/api/app/core/rbac.py`)

> Сгенерировано из `ROLE_PERMISSIONS`, `MFA_PROTECTED` (`app/api/deps.py`) и `PERMISSION_DESCRIPTIONS`. Backend — граница доверия: permissions проверяются `Depends(require(Perm.X))`, frontend лишь скрывает UI. Роли назначаются через `user_roles` (bootstrap заполняет `roles`/`permissions`/`role_permissions` из этого же словаря).

## Роли

| Код | ru | kk | en | Административная (MFA) | Описание ТЗ §4 |
|---|---|---|---|---|---|
| `student` | Студент | Студент | Student | нет | System check, идентификация, экзамен, результаты, апелляция |
| `teacher` | Преподаватель | Оқытушы | Teacher | нет | Банк вопросов, экзамены, назначения, результаты, review |
| `proctor` | Проктор | Проктор | Proctor | нет | Live-наблюдение, очередь инцидентов, сообщения, review |
| `committee` | Экзаменационная комиссия | Емтихан комиссиясы | Exam Committee | нет | Спорные случаи, итоговые решения, апелляции |
| `admin` | Администратор | Әкімші | Administrator | да | Пользователи, роли, политики, AI-пороги, интеграции, аудит |
| `super_admin` | Супер-администратор (SaaS) | Супер-әкімші (SaaS) | Super Admin (SaaS) | да | Только для SaaS: tenants, branding, системные лимиты |

Обозначения: ✓ — право входит в роль; 🔐 — право из `MFA_PROTECTED`: для административных ролей (`admin`, `super_admin`) требует подтверждённого MFA в текущем access token (`mfa=true`), иначе 403 `mfa_required`. Для неадминистративных ролей отметка 🔐 не применяется.

## Матрица

| Permission | Описание | student | teacher | proctor | committee | admin | super_admin |
|---|---|---|---|---|---|---|---|
| **Пользователи и организация** | |  |  |  |  |  |  |
| `users:read` | Просмотр пользователей организации |  | ✓ | ✓ | ✓ | ✓ | ✓ |
| `users:write` | Создание/изменение/деактивация пользователей |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `roles:manage` | Назначение ролей |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `groups:manage` | Группы и членство |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `orgs:manage` | Настройки организации, подразделения |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| **Учебный контент** | |  |  |  |  |  |  |
| `courses:read` | Просмотр курсов |  | ✓ |  |  | ✓ | ✓ |
| `courses:write` | Создание/изменение курсов |  | ✓ |  |  | ✓ | ✓ |
| `questions:read` | Просмотр банков и вопросов |  | ✓ |  |  | ✓ | ✓ |
| `questions:write` | Создание/изменение вопросов |  | ✓ |  |  | ✓ | ✓ |
| `questions:import_export` | Импорт/экспорт вопросов (§8) |  | ✓ |  |  | ✓ | ✓ |
| `exams:read` | Просмотр экзаменов (студент — доступных ему) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `exams:write` | Создание/изменение экзаменов |  | ✓ |  |  | ✓ | ✓ |
| `exams:publish` | Публикация/архивация |  | ✓ |  |  | ✓ | ✓ |
| `exams:assign` | Назначение студентам и группам |  | ✓ |  |  | ✓ | ✓ |
| **Сессии и результаты** | |  |  |  |  |  |  |
| `sessions:take` | Прохождение экзамена (создание/старт/ответы/события собственной сессии) | ✓ |  |  |  | ✓ | ✓ |
| `sessions:read` | Просмотр сессий (в пределах своих экзаменов/организации) |  | ✓ | ✓ | ✓ | ✓ | ✓ |
| `sessions:manage` | Административное управление сессиями (доп. время, сброс попытки) |  |  |  |  | ✓ | ✓ |
| `results:read_own` | Просмотр собственных результатов (по results_visibility) | ✓ |  |  |  | ✓ | ✓ |
| `results:read` | Просмотр результатов студентов |  | ✓ |  | ✓ | ✓ | ✓ |
| `results:grade` | Ручное оценивание открытых вопросов |  | ✓ |  |  | ✓ | ✓ |
| `results:export` | Экспорт результатов |  | ✓ |  |  | ✓ | ✓ |
| `results:override` | Изменение ответа/оценки после финальной отправки — только административная процедура с аудитом (§11) |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| **Прокторинг** | |  |  |  |  |  |  |
| `proctor:live` | Панель live-наблюдения, WS /ws/proctor |  |  | ✓ |  | ✓ | ✓ |
| `proctor:message` | Сообщения/предупреждения студенту |  |  | ✓ |  | ✓ | ✓ |
| `proctor:terminate` | Принудительное завершение сессии |  |  | ✓ |  | ✓ | ✓ |
| `incidents:read` | Просмотр инцидентов, событий, факторов |  | ✓ | ✓ | ✓ | ✓ | ✓ |
| `incidents:review` | Решение CONFIRMED/REJECTED/INCONCLUSIVE |  | ✓ | ✓ | ✓ | ✓ | ✓ |
| `incidents:final` | Итоговые решения и пересмотр решений (Exam Committee) |  |  |  | ✓ | ✓ | ✓ |
| `incidents:create_manual` | Ручной инцидент PROCTOR_MANUAL |  |  | ✓ |  | ✓ | ✓ |
| `incidents:escalate` | Эскалация teacher/committee |  | ✓ | ✓ |  | ✓ | ✓ |
| `evidence:read` | Просмотр evidence — аудируется (§16) |  | ✓ | ✓ | ✓ | ✓ | ✓ |
| `evidence:download` | Скачивание evidence — аудируется |  |  |  | ✓ | ✓ | ✓ |
| `biometrics:read` | Доступ к биометрическим данным — раздельное право (§22) |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `risk:read` | Session risk, объяснение, таймлайн |  | ✓ | ✓ | ✓ | ✓ | ✓ |
| **Отчёты и апелляции** | |  |  |  |  |  |  |
| `reports:read` | Отчёты по сессиям/экзаменам |  | ✓ |  | ✓ | ✓ | ✓ |
| `reports:export` | Экспорт отчётов |  | ✓ |  |  | ✓ | ✓ |
| `appeals:submit` | Подача апелляции | ✓ |  |  |  | ✓ | ✓ |
| `appeals:read` | Просмотр апелляций |  | ✓ |  | ✓ | ✓ | ✓ |
| `appeals:decide` | Решение по апелляции |  |  |  | ✓ | ✓ | ✓ |
| **Администрирование** | |  |  |  |  |  |  |
| `policies:read` | Чтение политик прокторинга (пороги, чувствительность) |  | ✓ |  | ✓ | ✓ | ✓ |
| `policies:manage` | Политики прокторинга |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `ai:read` | Чтение AI-моделей, профилей риска и каталога событий |  | ✓ | ✓ | ✓ | ✓ | ✓ |
| `ai:manage` | AI-модели, версии, пороги, профили |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `settings:manage` | Системные настройки |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `integrations:manage` | Platonus/LMS/LDAP/SSO/SMTP/SMS |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `retention:manage` | Retention policy |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `localization:manage` | Локализация |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `audit:read` | Audit log и security log, verify_chain |  |  |  |  | ✓ 🔐 | ✓ 🔐 |
| `monitoring:read` | Мониторинг сервисов, очередей, хранилища |  |  |  |  | ✓ | ✓ |
| `notifications:send` | Рассылка уведомлений |  |  |  |  | ✓ | ✓ |
| **SaaS** | |  |  |  |  |  |  |
| `tenants:manage` | Tenants (SaaS) |  |  |  |  |  | ✓ 🔐 |
| `branding:manage` | White-label branding (SaaS) |  |  |  |  |  | ✓ 🔐 |

## Итого прав по ролям

| Роль | Количество permissions |
|---|---|
| `student` | 4 из 50 |
| `teacher` | 22 из 50 |
| `proctor` | 12 из 50 |
| `committee` | 13 из 50 |
| `admin` | 48 из 50 |
| `super_admin` | 50 из 50 |

## Правила, не выражаемые матрицей

- **Владение объектами** проверяется в сервисах (conventions, правило 2): студент видит только свои сессии/результаты/апелляции; преподаватель — свои курсы/экзамены либо любые в организации при `results:read`; проктор — экзамены, где он назначен (`exam_assignments.proctor_ids`) или все экзамены организации при `proctor:live`.
- **Организация**: любой объектный запрос фильтруется по `CurrentUser.organization_id`; кросс-tenant доступ (`ensure_same_org`) разрешён только `super_admin` (ADR-018).
- **MFA**: `admin`/`super_admin` без пройденного MFA получают токен с `mfa=false` и `mfa_setup_required=true`; права 🔐 недоступны до `POST /auth/mfa/verify`. Отключить MFA администратор не может (`MFA_REQUIRED_FOR_ADMIN=true`).
- **WebSocket**: `/ws/sessions/{id}` — владелец сессии или пользователь с `proctor:live` в той же организации; `/ws/proctor` — любое из `proctor:live | incidents:review | monitoring:read`.
- **Раздельные права** (§22): результаты (`results:*`), evidence (`evidence:read/download`) и биометрия (`biometrics:read`) — независимые permissions; `biometrics:read` есть только у admin/super_admin (🔐), просмотр evidence — у teacher/proctor/committee/admin, скачивание — только committee/admin.
- **Аудит**: действия с `results:override`, `incidents:*`, `evidence:*`, `biometrics:read`, `policies/ai/settings/integrations/retention/roles/users:write` — обязательно через `write_audit` (ADR-010).

## Тестовые учётные записи (bootstrap demo, не production)

| Email | Роль | MFA |
|---|---|---|
| `admin@example.edu` | admin | обязателен (`BOOTSTRAP_ADMIN_PASSWORD`) |
| `teacher@example.edu` | teacher | нет |
| `proctor@example.edu` | proctor | нет |
| `committee@example.edu` | committee | нет |
| `student@example.edu, student2@…, student3@…` | student | нет |

Пароль demo-пользователей — `Demo-Pass-123!` (`app/bootstrap.py::DEMO_PASSWORD`); demo создаётся только при `SEED_DEMO_DATA=true` и не в production.
