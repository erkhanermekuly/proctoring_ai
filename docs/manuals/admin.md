# Руководство администратора

Функции администратора (ТЗ §10): пользователи, роли, группы, подразделения; LDAP/AD и Platonus sync; SSO; политики прокторинга; AI-модели, версии, пороги, профили; retention; audit и security log; мониторинг; интеграции; локализация; SaaS-брендинг.

## 0. Первый вход и MFA
Администратор создаётся bootstrap-скриптом (`BOOTSTRAP_ADMIN_EMAIL/PASSWORD`). Для административных ролей MFA обязателен (ТЗ §22): при первом входе откройте «Профиль → Настроить MFA», отсканируйте секрет в приложении-аутентификаторе, сохраните коды восстановления. Без подтверждённого MFA административные операции недоступны (`mfa_required`).

## 1. Мониторинг (`/admin`)
Состояние БД, Redis, MinIO, глубина очередей Celery, активные сессии, WebSocket-соединения, использование bucket'ов, ссылка на Grafana (дашборды: exams, api, realtime, storage, ai-quality, incidents — ТЗ §25).

## 2. Пользователи и группы
- «Пользователи»: создание (email, ФИО, ID студента, роли, пароль или временный), поиск и фильтр по роли, деактивация/активация, сброс пароля, история действий; импорт CSV (`email, full_name, student_id, group_code, role`).
- «Группы и подразделения»: группы (источник local/platonus/ldap), участники, подразделения. Группы используются для назначения экзаменов.
- Роли: Student, Teacher, Proctor, Administrator, Exam Committee; Super Admin — только в SaaS-режиме (ТЗ §4).

## 3. Политики прокторинга
Глобальные шаблоны для режимов Manual / Hybrid / Full AI / Recorded Review и политики организации. Разделы: детекторы (в т.ч. отключение gaze/behavior правил для accommodations — ТЗ §27), пороги, идентификация (face verification, liveness, порог, периодичность), evidence (pre/post 5–10 с, retention), offline (continue/pause/terminate, grace), браузер (fullscreen, screen share, copy/paste, lockdown), приватность (live video, screen monitoring, версия уведомления), inference (2–10 FPS, порядок backend'ов). Каждое сохранение создаёт новую версию; активные сессии продолжают работать по зафиксированной при старте версии (ТЗ §22).

## 4. AI-модели и профили
- Модели: face_landmarker, face_embedder, object_detector, voice_activity, scene_quality — версии, артефакты, метрики (precision/recall/F1/FPR/FNR — ТЗ §37), активация версии. Model cards: `docs/ai/model-cards.md`.
- Профили чувствительности Risk Engine (ТЗ §15): Low/Balanced/Strict — системные (только чтение); Custom создаётся копией с изменёнными весами (w), сочетаниями (γ), порогами уровней, окном, сглаживанием, минимальным качеством, порогом evidence и отключёнными сигналами. Каждая версия хранит автора, дату и комментарий. «Preview» рассчитывает risk score и объяснение для набора событий.

## 5. Интеграции (ТЗ §19)
Подключения через adapter layer: Platonus (синхронизация студентов, групп, дисциплин, экзаменов, результатов), Moodle/LMS (LTI 1.3: JWKS и launch URL), LDAP/AD (LDAPS, синхронизация и вход), SSO OIDC (URL старта) и SAML2 (metadata/ACS; требует optional-зависимости), SMTP, SMS-провайдер. Конфигурация хранится без секретов; секреты — ссылкой `env:NAME` или `file:/path` (Vault/Kubernetes Secrets). Задачи синхронизации выполняются worker'ом; журнал — в разделе «Задачи синхронизации».

## 6. Аудит
Неизменяемый журнал (actor, action, object, old/new, IP, время) с hash-chain; кнопка «Проверить целостность» выполняет verify chain; экспорт CSV/JSON. Просмотр evidence и биометрии аудируется отдельно (ТЗ §16, §22).

## 7. Настройки
- Системные настройки (JSON), секретные значения маскируются.
- Retention: дни хранения evidence, identity capture, exports, событий, уведомлений; флаг «хранить evidence подтверждённых инцидентов». Legal hold для отдельных файлов — в карточке инцидента/через API (`POST /media/{id}/legal-hold`).
- Уведомление о прокторинге и обработке данных (ru/kk/en) и его версия — показывается студенту перед экзаменом.

## 8. Локализация
Переопределение строк интерфейса организации по локалям ru/kk/en (ключи `namespace:path`).

## 9. Эксплуатация
См. `docs/operations/deployment.md`, `runbook.md`, `backup-restore-dr.md`. Production-чек-лист — ТЗ §31.
