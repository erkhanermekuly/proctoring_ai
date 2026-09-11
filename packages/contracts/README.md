# @proctoring/contracts

Общие контракты, на которые опираются backend, worker, web и client-ai:

- `events.json` — нормализованный каталог событий (ТЗ §34) с severity, category (academic/technical), family, detector;
- `states.json` — lifecycle сессии, инцидента, экзамена, апелляции, media (ТЗ §35);
- `ws-events.md` — спецификация WebSocket (ТЗ §18);
- `src/index.ts` — TypeScript-типы (ClientProctoringEvent, SensorStatus, WsEnvelope и др.).

Python читает те же файлы (`app/core/states.py`, `risk_engine/profiles.py`); тесты `test/catalog.test.mjs` проверяют полноту каталога по ТЗ.
