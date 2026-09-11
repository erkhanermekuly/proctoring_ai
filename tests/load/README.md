# tests/load

- `k6/` — сценарии k6 (`exam-flow.js`, `ws-load.js`), профили 500/1k/5k/10k, README с интерпретацией (ТЗ §24, §29).
- `seed_users.py` — создание N студентов, группы, экзамена и назначений через admin API (httpx).

## Лимиты запросов при нагрузке с одного хоста

Все VU k6 приходят с одного IP, поэтому rate limiting (ТЗ §22) сработает раньше целевой нагрузки: nginx-зона `auth` в `infra/docker/nginx/gateway.conf` и `RATE_LIMIT_AUTH`/`RATE_LIMIT_EVENTS`/`RATE_LIMIT_UPLOAD` в `.env`. На нагрузочном стенде увеличьте эти значения (например, `RATE_LIMIT_AUTH=2000/60`) либо направьте k6 напрямую на API-tier (`BASE_URL=http://localhost:8010`, `WS_BASE=ws://localhost:8010/api/v1/ws`), а gateway-лимиты проверяйте отдельным security-тестом. Перед запуском создайте студентов: `apps/api/.venv/bin/python tests/load/seed_users.py --base-url http://localhost:8080 --count 100 --totp-secret <секрет MFA администратора>`.
