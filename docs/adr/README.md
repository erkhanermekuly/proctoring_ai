# Architecture Decision Records (ADR)

Журнал архитектурных решений платформы онлайн-прокторинга. ADR-001…ADR-008 соответствуют таблице ТЗ §36; ADR-009…ADR-023 фиксируют допущения, принятые в коде (Sprint 0–1) и влияющие на все последующие домены.

## Индекс

| ADR | Решение | Причина (ТЗ §36) / контекст | Статус |
|---|---|---|---|
| [ADR-001](ADR-001-local-browser-ai.md) | Local browser AI | privacy и снижение server cost | Принято |
| [ADR-002](ADR-002-event-based-evidence.md) | Event-based evidence | privacy-by-design и снижение storage | Принято |
| [ADR-003](ADR-003-human-in-the-loop.md) | Human-in-the-loop | снижение false accusation risk | Принято |
| [ADR-004](ADR-004-webgpu-wasm-fallback.md) | WebGPU → WASM fallback | совместимость устройств | Принято |
| [ADR-005](ADR-005-mysql-minio.md) | MySQL + MinIO | разделение transactional metadata и binary evidence | Принято |
| [ADR-006](ADR-006-stateless-backend-redis.md) | Stateless backend + Redis | horizontal scaling | Принято |
| [ADR-007](ADR-007-versioned-model-policy.md) | Versioned model/policy | воспроизводимость и научная оценка | Принято |
| [ADR-008](ADR-008-adapter-layer.md) | Adapter layer | независимость от Platonus/LMS/SSO vendors | Принято |
| [ADR-009](ADR-009-uuid-idempotency.md) | UUID `CHAR(36)` PK; идемпотентные `client_event_id` / `idempotency_key` | §17 идемпотентность, §23 offline sync | Принято |
| [ADR-010](ADR-010-hash-chain-audit.md) | Hash-chain audit log (`prev_hash`/`entry_hash`, `verify_chain`) | §28 «неизменяемая история» | Принято |
| [ADR-011](ADR-011-auth-jwt-refresh-mfa.md) | JWT access 15 мин + refresh rotation (family, reuse detection), HttpOnly cookie + тело, CSRF-заголовок, MFA TOTP для admin | §22 | Принято |
| [ADR-012](ADR-012-websocket-auth-pubsub.md) | WebSocket: auth первым сообщением, Redis Pub/Sub `ws:session/ws:exam/ws:org` | §18, §24 | Принято |
| [ADR-013](ADR-013-risk-engine-semantics.md) | Risk Engine: семантика s/q/w/γ, temporal confirmation, technical/academic, EMA, эскалация, профили | §15 | Заменено ADR-022 (кроме группировки инцидентов) |
| [ADR-014](ADR-014-session-snapshot-versions.md) | Snapshot policy / AI-profile / model versions в сессии | §22, §31 | Принято |
| [ADR-015](ADR-015-monorepo-layout.md) | Монорепозиторий: uv path-deps, npm workspaces, Alembic в `db/migrations` | §33 | Принято |
| [ADR-016](ADR-016-pilot-ports-isolation.md) | Порты пилота и изоляция от других сервисов хоста | §6.1, §24 Pilot | Принято |
| [ADR-017](ADR-017-evidence-pipeline.md) | Evidence: encrypted ring buffer → presigned URL + SSE MinIO, fallback backend streaming, object key §21 | §16, §21 | Принято |
| [ADR-018](ADR-018-multitenancy.md) | Многоарендность через `organizations`; `super_admin` только в SaaS | §4, §10 | Принято |
| [ADR-019](ADR-019-admin-integrations-conventions.md) | Версионирование политик `policy-1.0.N` / AI-профилей `custom-N`, секреты интеграций только через `secret_ref`, SSO exchange-code, экспорт отчётов в MinIO | §10, §15, §19, §22, §37 | Принято |
| [ADR-020](ADR-020-face-verification.md) | Сверка лица: эталон задаёт сотрудник (`biometrics:manage`), сверка в браузере, выравнивание по 5 точкам, Platt-калибровка эмбеддера в manifest, `confidence` = вероятность «тот же человек» | §12, §13, §22, §27 | Эталон и права — в силе; модель сверки заменена ADR-022 |
| [ADR-021](ADR-021-live-view.md) | Live-наблюдение: WebRTC P2P по запросу проктора, сигналинг через сокет сессии, запасные кадры, отдельное согласие `live_view` и индикатор у студента | §3, §6, §9, §13, §22, §27 | Принято |
| [ADR-022](ADR-022-openproctor-ai-logic.md) | AI-логика OpenProctorAI 1:1: face-api.js + COCO-SSD, проверка раз в секунду, мгновенные нарушения с дебаунсом, предупреждения студенту, evidence 15+5 с, risk count·20 / Σseverity·5, авто-вердикт с override человека | решение заказчика; отступления от §6.1, §13, §15, §16 | Принято |
| [ADR-023](ADR-023-minimal-exam-and-course-creation.md) | Создание экзамена на одном экране (остальное — в «Настроить подробнее»), переход сразу к первому вопросу; код курса необязателен и генерируется из названия, курс заводится прямо в форме экзамена | §8, §5, §27; упрощение пути преподавателя | Принято |
| [ADR-024](ADR-024-identity-check-one-shot.md) | Проверка личности одним снимком: liveness `passive` по умолчанию (лицо в кадре, без задания «моргните»), сверка с эталоном и присутствие за один прогон, автозапуск при готовности камеры | §12, §3, §27; требование заказчика, отступление от OpenProctorAI blink | Принято |
| [ADR-025](ADR-025-evidence-delivery-and-window.md) | Evidence: запасная доставка через backend при недоступности хранилища браузеру, привязка клипа к инциденту на обоих путях загрузки, окно записи из политики (по умолчанию 10 с до / 8 после) | §16, §21, §29; заменяет 15/5 из ADR-022 | Принято |

## Шаблон

```markdown
# ADR-0NN: <краткое название решения>

| Поле | Значение |
|---|---|
| Статус | Предложено / Принято / Устарело / Заменено ADR-0MM |
| Дата | YYYY-MM-DD |
| Авторы | … |
| ТЗ | §… |

## Контекст
Что требуется и какие ограничения действуют (со ссылками на разделы ТЗ).

## Решение
Что именно принято; ключевые параметры и инварианты.

## Причина
Почему выбран этот вариант; рассмотренные альтернативы.

## Последствия
Положительные, отрицательные, риски и меры по их снижению.

## Ссылки на код
Файлы/модули, реализующие решение.

## Связанные ADR
```

## Правила ведения

- Один ADR — одно решение. Изменение принятого решения оформляется новым ADR со статусом «Заменяет ADR-0NN»; старый получает статус «Заменён».
- Каждый ADR ссылается на разделы ТЗ и на код (файлы в монорепозитории), чтобы решение было проверяемым.
- Номер ADR не переиспользуется.
