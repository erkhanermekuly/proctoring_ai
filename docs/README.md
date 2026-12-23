# Документация платформы онлайн-прокторинга

Главный источник требований — `ТЗ_Система_онлайн_прокторинга_AI_полная_версия.pdf` в корне
репозитория; порядок инженерной работы — `master promt.md`; обзор проекта, быстрый старт и
проверки — [../README.md](../README.md). Документы этого каталога описывают систему **так, как она
реализована**; всё запланированное, но не реализованное, помечено явно (разделы «Ограничения» и
«Не реализовано»).

## Как читать

| Если нужно… | Начните с |
|---|---|
| понять архитектуру и потоки данных | [architecture/c4.md](architecture/c4.md) |
| найти таблицу, колонку, срок хранения, класс данных | [architecture/data-model.md](architecture/data-model.md) |
| понять статусы сессии, инцидента, апелляции и кто их меняет | [architecture/state-machines.md](architecture/state-machines.md) |
| интегрироваться с API или WebSocket | [api/contracts.md](api/contracts.md), [api/websocket.md](api/websocket.md), [api/openapi.json](api/openapi.json) |
| оценить угрозы и меры защиты | [security/threat-model.md](security/threat-model.md), [security/checklist.md](security/checklist.md) |
| узнать, как работают и чем ограничены AI-детекторы и Risk Engine | [ai/model-cards.md](ai/model-cards.md) |
| понять, почему принято архитектурное решение | [adr/](#архитектурные-решения-adr) |
| развернуть, масштабировать, сделать резервную копию | [operations/](#эксплуатация) |
| применить токены, иконки и орнамент интерфейса | [design/README.md](design/README.md) |

## Дизайн-система

- [design/README.md](design/README.md) — дизайн-система «Өрнек» интерфейса `apps/web`:
  палитра и токены, шрифт Golos Text, иконки в духе SF Symbols, библиотека казахского орнамента,
  компоненты, пресеты оформления, галерея `design.html`.

## Архитектура

- [architecture/c4.md](architecture/c4.md) — модель C4 (контекст, контейнеры, компоненты API,
  браузерного клиента и worker'а) и диаграммы потоков: аутентификация, автосохранение ответов,
  outbox событий, evidence, realtime-каналы, проверка личности, оценивание, апелляции.
- [architecture/data-model.md](architecture/data-model.md) — ER-диаграммы всех таблиц, полный
  список внешних ключей, словарь данных (типы, NULL, смысл, класс ПДн/биометрии, кто пишет,
  retention), неизменяемые таблицы, соглашения `DATETIME(6)` UTC и `utf8mb4_bin`.
- [architecture/state-machines.md](architecture/state-machines.md) — автоматы состояний сессии,
  инцидента, апелляции, evidence и проверки личности (ТЗ §35) с инициаторами переходов.

## API и контракты

- [api/contracts.md](api/contracts.md) — контракты REST и WebSocket между `apps/api`, `apps/web` и
  инфраструктурой, коды ошибок, форматы ответов, политика прокторинга, модули и владельцы.
- [api/websocket.md](api/websocket.md) — спецификация WebSocket-событий (ТЗ §32): подключение и
  аутентификация первым сообщением, коды закрытия, аудитории и каналы, все сообщения сервера с
  полями и примерами, порядок и гарантии доставки, восстановление через REST, лимиты.
- [api/openapi.json](api/openapi.json) — зафиксированная схема OpenAPI 3.1 REST API. Пишется
  `apps/api/scripts/export_openapi.py` (`.venv/bin/python apps/api/scripts/export_openapi.py`),
  расхождение с кодом ловит тест `apps/api/tests/test_openapi_export.py`. Работающее приложение
  отдаёт схему и по `/api/v1/openapi.json`, `/api/v1/docs` (кроме `APP_ENV=production`).

## Безопасность и приватность

- [security/threat-model.md](security/threat-model.md) — активы, нарушители, границы доверия,
  STRIDE по компонентам и потокам, остаточные риски.
- [security/checklist.md](security/checklist.md) — чеклист по разделам OWASP ASVS 5.0 и OWASP
  Top 10:2021 со статусами и ссылками на код, privacy by design.

## AI

- [research/study-protocol.md](research/study-protocol.md) — проект протокола исследования SQL.JOIN.01
  для подписи (HYB-10): ход, показатели, размер выборки, согласие, апелляции.
- [ai/t04-protocol.md](ai/t04-protocol.md) — проект протокола испытаний моделей T04 (HYB-07):
  кандидат PAD, набор данных, критерии, порядок, замеры ресурсов.
- [ai/semantics-protocol.md](ai/semantics-protocol.md) — разметка ответов A07/A08 (HYB-09): что умеют
  правила, корпус, критерии, инженерная проба моделей.
- [ai/model-cards.md](ai/model-cards.md) — карточки моделей BlazeFace short-range, EfficientDet-Lite0,
  резервного детектора Shape Detection, RMS-VAD, правил Risk Engine `risk-rules-v2`; версии и
  SHA-256, пороги временного подтверждения, ограничения, fairness, план оценки (ТЗ §37), запуск
  `apps/web/scripts/ai-browser-check.mjs` и его результаты.
- [../apps/web/public/models/MODELS.md](../apps/web/public/models/MODELS.md) — реестр файлов
  моделей, поставляемых с фронтендом.

## Архитектурные решения (ADR)

Номера ADR-001…ADR-008 закреплены ТЗ §36; дальнейшие решения нумеруются с ADR-009.

| ADR | Решение | Основание ТЗ |
|---|---|---|
| [ADR-001](adr/ADR-001-local-browser-ai.md) | Локальный AI в браузере | privacy, снижение server cost |
| [ADR-002](adr/ADR-002-event-based-evidence.md) | Событийная запись evidence | privacy by design, объём хранения |
| [ADR-003](adr/ADR-003-human-in-the-loop.md) | Human-in-the-loop | снижение риска ложного обвинения |
| [ADR-004](adr/ADR-004-webgpu-wasm-fallback.md) | Ускоренный inference с переходом на WASM/CPU | совместимость устройств |
| [ADR-005](adr/ADR-005-mysql-minio.md) | MySQL для метаданных, закрытый MinIO для бинарных объектов | разделение transactional metadata и binary evidence |
| [ADR-006](adr/ADR-006-stateless-backend-redis.md) | Stateless backend, Redis, отдельный worker | горизонтальное масштабирование |
| [ADR-007](adr/ADR-007-versioned-model-policy.md) | Версии моделей, правил и политики фиксируются в сессии | воспроизводимость, научная оценка |
| [ADR-008](adr/ADR-008-adapter-layer.md) | Интеграции через adapter/provider layer (реализовано частично) | независимость от поставщиков |
| [ADR-009](adr/ADR-009-exam-scope-authorization.md) | Область доступа к экзамену (ранее ADR-004) | RBAC, разделение прав |
| [ADR-010](adr/ADR-010-refresh-token-cookie.md) | Refresh-токен в HttpOnly cookie, access в памяти (ранее ADR-005) | безопасность сеанса |
| [ADR-011](adr/ADR-011-same-origin-media-delivery.md) | Выдача медиа через `/api/v1/media/{token}` вместо presigned URL | закрытый MinIO, аудит доступа |
| [ADR-012](adr/ADR-012-mysql-datetime6-read-committed.md) | `DATETIME(6)` UTC и READ COMMITTED в MySQL | точность времени, отсутствие взаимоблокировок |
| [ADR-013](adr/ADR-013-hybrid-identity.md) | Профиль `HYBRID_IDENTITY`: серверная проверка личности до допуска, локальный прокторинг (предложено) | план доработки v2.0, пилот PhD |

## Эксплуатация

- [operations/deployment.md](operations/deployment.md) — развёртывание (Docker Compose, pilot):
  компоненты, переменные окружения, первый запуск, обновления, TLS, закрытый MinIO.
- [operations/backup-restore.md](operations/backup-restore.md) — резервное копирование, PITR,
  восстановление, учения.
- [operations/scaling.md](operations/scaling.md) — масштабирование, HA-профиль, нагрузочное
  тестирование.
- [operations/load-and-recovery.md](operations/load-and-recovery.md) — нагрузка, сбои и
  восстановление `HYBRID_IDENTITY`, план ёмкости, условия Production (HYB-12).
- [operations/tls.md](operations/tls.md) — сертификаты и TLS на шлюзе.
- [operations/monitoring.md](operations/monitoring.md) — метрики, дашборды и алерты (профиль
  compose `monitoring`).
- [operations/local-only-pilot.md](operations/local-only-pilot.md) — режим `LOCAL_ONLY`: профили
  обработки, заморозка политики попытки, совместимость с записью и Live View, закрытые
  маршруты, пауза при критическом отказе, откат, приёмочные проверки.
- [operations/network-acceptance.md](operations/network-acceptance.md) — сетевая приёмка T01–T03
  на закрытом TLS-стенде (HYB-06): состав, источники данных, запуск, результаты.
- [operations/pilot-admission.md](operations/pilot-admission.md) — акт допуска пилота (HYB-11):
  проверенный коммит, режимы, результаты, риски, подписи.
- [operations/local-only-network.md](operations/local-only-network.md) — сетевой протокол
  `LOCAL_ONLY` без сырых данных: разрешённые запросы, что остаётся на сервере и в браузере,
  проверка трафика в тестах и на стенде.
- [operations/hybrid-identity-baseline.md](operations/hybrid-identity-baseline.md) — исходное
  состояние перед профилем `HYBRID_IDENTITY` (HYB-00): базовый SHA, результаты тестов,
  расхождения с ADR-013, статусы H00–H12 и T01–T06.
- Инфраструктура: `infra/docker/compose.yml`, `infra/docker/compose.ha.yml`, `infra/backup/`,
  `infra/tls/`, мониторинг — `infra/monitoring/` (профиль compose `monitoring`).

## Руководства пользователей

Руководства для каждой роли (ТЗ §31, §32 «User manuals»), версия 0.1.0:

- [user/README.md](user/README.md) — кому что читать, разделы меню по ролям, вход, системные
  требования, глоссарий;
- [user/student.md](user/student.md) — студент: подготовка, проверка оборудования и личности,
  экзамен, сдача, результаты, апелляция, что записывается, решение проблем;
- [user/teacher.md](user/teacher.md) — преподаватель: банк вопросов и 10 типов вопросов,
  импорт/экспорт, экзамены, назначения и индивидуальные условия, проверка работ, отчёты и CSV;
- [user/proctor.md](user/proctor.md) — проктор: мониторинг, оценка риска, инциденты, evidence,
  проверка личности, сообщения, завершение попытки;
- [user/administrator.md](user/administrator.md) — администратор: первый вход, пользователи, роли и
  права, группы, импорт CSV, аудит, политики прокторинга, интеграции, безопасность;
- [user/committee.md](user/committee.md) — экзаменационная комиссия: апелляции и спорные случаи;
- [user/pilot-ru.md](user/pilot-ru.md), [user/pilot-kk.md](user/pilot-kk.md) — пилот `LOCAL_ONLY`:
  инструкция участнику, сотруднику в аудитории и организатору на русском и казахском.

Журнал изменений и известные ограничения выпуска (ТЗ §32 «Release notes/changelog») —
[../CHANGELOG.md](../CHANGELOG.md).

## Тесты и проверки

- [../tests/e2e/README.md](../tests/e2e/README.md) — сквозные сценарии Playwright (ТЗ §29).
- [operations/e2e-triage.md](operations/e2e-triage.md) — разбор 19 падавших сценариев E2E (HYB-13).
- [../tests/load/README.md](../tests/load/README.md) — нагрузочные сценарии k6.
- `apps/api/tests/` — тесты API (SQLite по умолчанию, MySQL — с `TEST_DATABASE_URL`).
- `apps/web/src/**/*.test.ts` — модульные тесты фронтенда (Vitest).
- `apps/web/scripts/ai-browser-check.mjs` — проверка клиентского AI в реальном Chromium
  ([ai/model-cards.md](ai/model-cards.md), раздел 10).
- CI — `.github/workflows/ci.yml`.

## Соответствие комплекту поставки (ТЗ §32)

| Пункт ТЗ §32 | Где | Состояние |
|---|---|---|
| Frontend source code | `apps/web` | есть |
| Backend source code | `apps/api` | есть |
| Client AI package | `apps/web/src/proctoring`, `apps/web/public/models` (отдельного пакета `packages/client-ai` нет) | есть, внутри фронтенда |
| MySQL migrations | `apps/api/migrations/versions` | есть |
| Docker/Helm manifests | `infra/docker` (Compose); Helm/Kubernetes | Compose есть; Helm — нет |
| OpenAPI specification | [api/openapi.json](api/openapi.json) (экспорт `apps/api/scripts/export_openapi.py`, проверка — `apps/api/tests/test_openapi_export.py`), контракты — [api/contracts.md](api/contracts.md) | есть |
| WebSocket event specification | [api/websocket.md](api/websocket.md), поток 4.5 в [architecture/c4.md](architecture/c4.md) | есть |
| ER diagram и data dictionary | [architecture/data-model.md](architecture/data-model.md) | есть |
| C4/UML diagrams | [architecture/c4.md](architecture/c4.md), [architecture/state-machines.md](architecture/state-machines.md) | есть |
| Threat model и security checklist | [security/](#безопасность-и-приватность) | есть |
| AI model cards/versions/metrics/limitations | [ai/model-cards.md](ai/model-cards.md) | есть; количественные метрики — план |
| Unit, integration, E2E, load tests | `apps/api/tests`, `apps/web/src/**/*.test.ts`, `tests/e2e`, `tests/load` | есть |
| Operations runbook | [operations/](#эксплуатация) | есть |
| Backup/restore/DR documentation | [operations/backup-restore.md](operations/backup-restore.md) | есть |
| User manuals | [user/](user/README.md) | есть (студент, преподаватель, проктор, администратор, комиссия) |
| Release notes/changelog | [../CHANGELOG.md](../CHANGELOG.md) | есть (0.1.0) |

## Правила ведения документации

- Язык документации — русский; идентификаторы кода, API и таблиц — как в коде.
- Диаграммы — Mermaid (GitHub отображает их в Markdown).
- Документ обновляется в том же изменении, что и код, который он описывает (`master promt.md`,
  Definition of Done); контракты API — в `docs/api/contracts.md`.
- Решение, меняющее архитектуру, оформляется новым ADR; принятые ADR не переписываются, изменения
  дописываются разделом «Уточнения после принятия» или новым ADR.
