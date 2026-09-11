# Нагрузочное тестирование (k6) — ТЗ §24, §29

| Скрипт | Что проверяет | Пороговые значения |
|---|---|---|
| `exam-flow.js` | REST-сценарий экзамена: login → exams/available → sessions → system-check → consent → identity → start → autosave 5 с / heartbeat 10 с / events ×5 15 с → submit | REST p95 < 500 мс, autosave p95 < 800 мс, ошибки < 1 % |
| `ws-load.js` | WebSocket `/api/v1/ws/sessions/{id}`: auth первым сообщением, heartbeat/ack, `exam.time_sync` дрейф и интервал, ping/pong, sensor.status | connect/auth p95 < 1 с, ack p95 < 500 мс, дрейф p95 < 2 с, ошибки < 1 % |

Профили `PROFILE=smoke|500|1k|5k|10k` (`lib/profiles.js`): число VU, ramp-up/hold/ramp-down. Каждый VU — один студент (`student{N}@example.edu` / `Demo-Pass-123!`, `USER_COUNT` = сколько создано seed-скриптом).

## Подготовка

```bash
make up                                             # пилотный стек, gateway http://localhost:8080
pip install httpx && python tests/load/seed_users.py --base-url http://localhost:8080 --count 500   # студенты + группа + экзамен + назначения
```

`seed_users.py` логинится администратором (`admin@example.edu`, MFA — передайте `--mfa-code` или используйте `--admin-password`/`ADMIN_TOTP_SECRET`), создаёт N студентов, группу `load-test`, тестовый экзамен «Load test» (если нет `--exam-id`) и назначения. Идемпотентен (повторный запуск пропускает существующее).

## Запуск

```bash
# REST, 500 пользователей (Pilot)
docker run --rm -i --network host -v "$PWD/tests/load/k6:/scripts:ro" grafana/k6:0.54.0 run \
  -e BASE_URL=http://localhost:8080 -e PROFILE=500 -e USER_COUNT=500 -e EXAM_MINUTES=10 /scripts/exam-flow.js

# WebSocket, 500 соединений
docker run --rm -i --network host -v "$PWD/tests/load/k6:/scripts:ro" grafana/k6:0.54.0 run \
  -e BASE_URL=http://localhost:8080 -e PROFILE=500 -e WS_HOLD_SECONDS=600 /scripts/ws-load.js

# Makefile: make k6 (PROFILE=500 по умолчанию), make k6-ws
```

Переменные: `BASE_URL`, `API_PREFIX` (`/api/v1`), `PROFILE`, `USER_COUNT`, `EXAM_ID` (иначе первый доступный), `EXAM_MINUTES`, `IDENTITY=true` (принудительно шаг identity), `WS_URL` (если WS-tier на другом хосте), `DEBUG=1` (тела ошибок). Итог: stdout + `summary-exam-flow-<profile>.json` (в смонтированный каталог — уберите `:ro`).

## Интерпретация

- `http_req_duration{kind:rest} p(95)` — SLO REST; `autosave_latency p(95)` — SLO autosave (ТЗ §24). Превышение при 500 VU на пилоте — смотреть Grafana «API» (маршрут с максимальным p95), «Storage» (MySQL connections/pool, slow queries, Celery очереди).
- `answers_rejected` должен быть 0 — критерий приёмки «нет потери ответов» (ТЗ §29). Не-нулевое значение при 5xx/429: проверить `RATE_LIMIT_*` (600 событий/мин на пользователя — норма батчей ×5 каждые 15 с) и пул БД.
- `flow_errors` включает 401/403/404 — обычно означает, что seed не выполнен, экзамен не назначен или `EXAM_ID` неверен.
- WS: `exam_time_sync_interval_ms` ≈ 30 000; `exam_time_sync_drift_ms` — задержка доставки + рассинхрон часов машины k6; `ws_closed_unexpected` > 0 — разрывы (лимиты gateway `limit_conn`, worker_connections nginx, таймауты).
- Смотрите одновременно алерты `APILatencyP95High`, `CeleryQueueDepthHigh`, `MySQLConnectionsHigh`, `ReconnectRateHigh`.

## Профили и инфраструктура (ТЗ §24)

| PROFILE | VU | Требуемая инфраструктура | Ожидание |
|---|---|---|---|
| smoke | 50 | любая (CI) | проверка сценария |
| 500 | 500 | Pilot: compose, 4 CPU / 8 ГБ (эта машина) | SLO выполняются; MySQL max_connections=400 достаточно |
| 1k | 1 000 | Medium: 3–5 API, Redis HA, MySQL replica, distributed MinIO (`values-medium.yaml`) | REST p95 < 500 мс |
| 5k | 5 000 | Medium/Large; k6 нужно распределять (`k6 --execution-segment` или k6-operator) — один хост k6 отдаёт ≈ 2–3k VU | требуется HPA |
| 10k | 10 000 | Large: Kubernetes, api-ws tier, HPA (`values-large.yaml`), несколько k6-раннеров | без потери ответов и роста очередей (§29) |

Прогон 5k/10k на пилотном compose-хосте не имеет смысла (ограничение CPU самого генератора и одного экземпляра API) — результат интерпретируется только на целевом профиле. Ограничьте `ulimit -n` ≥ 65536 на машине k6 и отключите rate limit gateway для IP k6 (или запускайте с нескольких IP), иначе 429 от `limit_req` исказит картину.
