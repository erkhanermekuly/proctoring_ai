# HYB-00: исходное состояние перед профилем HYBRID_IDENTITY

Отчёт по карточке HYB-00 плана доработки v2.0. Он фиксирует исходную версию кода, фактические
результаты тестов на ней и расхождения между кодом и целевым профилем из
[ADR-013](../adr/ADR-013-hybrid-identity.md). Код профиля `HYBRID_IDENTITY` в этой версии ещё не
написан.

## 1. Базовая версия

| Параметр | Значение |
|---|---|
| Исходная ветка | `pilot/processing-policy` |
| Базовый SHA | `01167908f208eae6accecc8aad3d6206c446dd2d` (совпадает с SHA предыдущего аудита) |
| Рабочая ветка | `pilot/hybrid-identity` (создана от базового SHA; история исходной ветки не менялась) |
| Дата прогона | 2026-12-21 |
| Python / ruff | 3.12.3 / 0.16.9 |
| Node (unit-тесты и сборка) | 22.23.3 (`node:22-bookworm-slim`, без сети); lint и typecheck — Node 18.19.1 |
| MySQL | 8.4.11 (`mysql:8.4`, временный контейнер, данные в tmpfs) |

## 2. Результаты на базовом SHA

Статусы: `PASS` — выполнено, ошибок нет; `FAIL` — выполнено, есть ошибки; `BLOCKED` — нельзя
выполнить без внешнего условия; `NOT_RUN` — не запускалось в этом прогоне.

| Проверка | Команда | Статус | Результат |
|---|---|---|---|
| ruff check | `ruff check apps/api` | PASS | All checks passed |
| ruff format | `ruff format --check apps/api` | PASS | 277 files already formatted |
| pytest, SQLite | `python -m pytest -q -p no:cacheprovider apps/api` | PASS | 746 passed, 9 skipped (в том числе 8 тестов только для MySQL), 6 мин 54 с |
| pytest, MySQL 8.4 | то же с `TEST_DATABASE_URL=mysql+asyncmy://…` | PASS | 754 passed, 1 skipped, 23 мин 57 с (тесты блокировок и миграций MySQL выполнены) |
| ESLint | `npm run lint` | PASS | без замечаний |
| TypeScript | `npm run typecheck` | PASS | без ошибок |
| Unit-тесты web | `npx vitest run` | PASS | 76 файлов, 428 тестов |
| Сборка web | `npm run build` | PASS | собрано |
| Chromium, LOCAL_ONLY | `browser_local_only.py` | PASS | 1 passed, 44 с: 16 шагов (вход → регистрация устройства → сверка → старт → обрыв сети → восстановление вкладки → сдача → выход), 60 запросов API, наибольшее тело 507 Б, интерфейсов вывода медиа (WebRTC, MediaRecorder и др.) — 0; Playwright 1.55.1, Chromium без сети, без шлюза |
| E2E-стенд с шлюзом и TLS | `tests/e2e`, `docs/operations/local-only-network.md` | NOT_RUN | отдельный origin не разворачивался: на сервере работают PROD и DEV |
| CI GitHub | `.github/workflows/ci.yml` | NOT_RUN | CI запускается на pull request и `main`; для ветки отчёт появится после открытия PR |

## 3. Расхождения с целевым профилем

Найдены при чтении кода на базовом SHA. Это не дефекты `LOCAL_ONLY`, а работы для `HYBRID_IDENTITY`.

| № | Где | Что найдено | Карточка |
|---|---|---|---|
| G1 | `processing_policy.py`, `config.py`, `sessionPolicy.ts` | Профилей два (`SERVER_ASSISTED`, `LOCAL_ONLY`); `HYBRID_IDENTITY` и версии `hybrid-1` нет | HYB-01 |
| G2 | `session_lifecycle_api.py` (`system-check`) | Попытка переходит сразу в `READY`, если в снимке `requires_identity_check` = false; для `HYBRID_IDENTITY` проверка должна быть обязательной | HYB-01 |
| G3 | `face_engine.py`, `identity_api.py` | Серверного PAD нет; признаки живости сообщает браузер в `X-Identity-Details` | HYB-02, HYB-07 |
| G4 | `identity_api.py` (`PUT identity-check`) | Снимок сохраняется в MinIO (`IdentityCheck.object_key`) — не подходит для пробы без постоянного хранения | HYB-02 |
| G5 | `identity_api.py` (`identity-probe`) | Клиент получает величину сходства; маршрут рассчитан на фазу `IN_PROGRESS` | HYB-02 (не переиспользовать) |
| G6 | `device_enrollment_api.py` (`identity_challenge`) | Challenge — JWT на 120 с; `jti` не учитывается. Повтор после перехода в `READY` отсекает проверка статуса, но серверной отметки об использовании нет | HYB-02 |
| G7 | `session_lifecycle_api.py` (`start`) | Старт проверяет только статус `READY`; записи допуска с профилем, версией и сроком нет | HYB-02 |
| G8 | `face_api.py` (`PUT /account/face-reference`) | Эталон снимает сам студент при первом входе; источник не подтверждается сотрудником | HYB-03 |
| G9 | `studies/observations.py` (A11) | Читается только `IdentityCheck`; для `LOCAL_ONLY` (`LocalIdentityConfirmation`) итог всегда `MANUAL_REVIEW` и вопрос `VERIFY_IDENTITY` | HYB-05 |
| G10 | `studies/observations.py` (A11) | Событие без доступного evidence помечается `MISSING`, отсюда `CHECK_GAPS`; в профилях без медиа это ложный сигнал (нужно `NOT_REQUIRED_BY_POLICY`) | HYB-05 |
| G11 | `apps/web/public/audio/prompts/manifest.json` | Манифест голосовых реплик пуст (`{"version":1,"lines":{}}`) | HYB-08 |
| G13 | `apps/api/tests/browser_phd.py` | При явном запуске без переменных opt-in падает с `KeyError: 'PHD_BROWSER'`, а не пропускается (как `browser_local_only.py`); в обычный прогон не входит | HYB-11 |
| G12 | `apps/api/tests` | `test_hybrid_identity.py` нет; тестов матрицы «профиль × фаза × маршрут × роль» для третьего профиля нет | HYB-01, HYB-02 |

## 4. Статусы приёмки

На базовом SHA. Статус меняется только по фактическому результату: наличие тестового файла не
означает успешного испытания.

| Критерий | Статус | Основание |
|---|---|---|
| H00 | BLOCKED | Отчёт и ADR подготовлены; ADR-013 ждёт согласования научного руководителя и ИБ |
| H01 | NOT_RUN | Профиль не реализован (G1, G2) |
| H02 | NOT_RUN | Серверный допуск не реализован (G3–G7) |
| H03 | BLOCKED | Нужны утверждённый источник эталона и регламент биометрии (G8) |
| H04 | NOT_RUN | Клиент гибридного профиля не реализован |
| H05 | NOT_RUN | A11 не исправлен (G9, G10) |
| H06 | BLOCKED | Нужен отдельный TLS-стенд с пилотной политикой |
| H07 | BLOCKED | Нужны размеченный набор, устройства и утверждённые пороги |
| H08 | BLOCKED | Реплики не утверждены методистом (G11) |
| H09 | NOT_RUN | Корпус и разметка не подготовлены |
| H10 | BLOCKED | Протокол не подписан |
| H11 | NOT_RUN | Зависит от H00–H10 |
| H12 | NOT_RUN | Зависит от H11 |

| Тест | `HYBRID_IDENTITY` | `LOCAL_ONLY` (контрольный вариант) |
|---|---|---|
| T01 | NOT_RUN | PASS: `test_acceptance_t01_t03.py` (SQLite, MySQL), `browser_local_only.py` |
| T02 | NOT_RUN | PASS: `test_acceptance_t01_t03.py` (SQLite, MySQL), `browser_local_only.py` |
| T03 | NOT_RUN | PASS: `test_acceptance_t01_t03.py` (SQLite, MySQL), `proctoringController.test.ts` |
| T04 | BLOCKED | BLOCKED: нужны устройства и размеченный набор |
| T05 | NOT_RUN | PASS: `test_acceptance_t05.py` (SQLite, MySQL) |
| T06 | NOT_RUN | PASS: `test_study_followup.py` (SQLite, MySQL) |

Для `LOCAL_ONLY` статус T01–T03, T05, T06 относится к автоматическим тестам API и Chromium без шлюза.
Сетевая проверка на стенде (`local-only-network.md`) в этом прогоне не выполнялась.

## 5. Изменения статусов после HYB-00

Таблицы выше — состояние на базовом SHA, они не переписываются.

| Дата | Критерий | Статус | Основание |
|---|---|---|---|
| 2026-12-21 | H00 | PASS | ADR-013 согласован научным руководителем и ИБ |
| 2026-12-21 | H01 | PASS (автоматические проверки) | HYB-01: `test_hybrid_policy.py` — матрица «профиль × фаза × назначение» для трёх развёртываний, нижняя граница профиля, несовместимые переключатели и неизвестные значения, заморозка профиля, обязательная проверка личности, допуск только по серверной записи, закрытые прежние маршруты, закрытая схема событий `hybrid-1`, пауза, изоляция стенда (30 тестов). Полный backend на SQLite: 776 passed, 9 skipped; затронутые тесты на MySQL 8.4: 73 passed; web: lint, typecheck, 76 файлов / 432 теста, сборка; Chromium `LOCAL_ONLY` без регрессии. Отдельный origin с `HYBRID_IDENTITY` на стенде не разворачивался — это часть H06 |

Закрыты расхождения G1 и G2; по G7 `start` проверяет запись допуска для `HYBRID_IDENTITY`
(сейчас её пишет только подтверждение сотрудником, серверная проверка 1:1 — HYB-02).

| Дата | Критерий | Статус | Основание |
|---|---|---|---|
| 2026-12-21 | H02 | PASS (автоматические проверки, тестовые движок и PAD) | HYB-02: `test_hybrid_identity.py` — допуск только через одноразовый challenge → PAD → 1:1 с эталоном с подтверждённым источником; повтор, чужой, истёкший и поддельный challenge не допускают; при отсутствии PAD или эталона проба не снимается; подмена → `MANUAL_REVIEW`; лимит 3 проб; размер и тип до чтения тела; закрыт на origin `LOCAL_ONLY`; проба не попадает в хранилище, БД и журналы; клиент не получает сходство и порог; сбой модели записывается как `UNAVAILABLE` (18 тестов). Полный backend на SQLite: 794 passed, 9 skipped; web: lint, typecheck, 76 файлов / 432 теста (новые подписи журнала аудита RU/KK/EN); затронутые тесты и дрейф миграций на MySQL 8.4: 90 passed. На стенде с реальной моделью PAD не проверялось: модели нет (HYB-07), подтверждённого источника эталона нет (HYB-03), поэтому на действующих данных серверный допуск отказывает до пробы |

| 2026-12-21 | H03 | PARTIAL | Источник эталона решён заказчиком: база, а при первом разе — очная регистрация преподавателем или администратором. `test_hybrid_reference.py`: роли и область, запрет самоподтверждения и замены, согласие и сверка документа, фото не хранится, закрыто после допуска и на `LOCAL_ONLY`. SQLite: 810 passed, 9 skipped; MySQL 8.4 с миграциями: 51 passed; web: 77 файлов / 435 тестов, сборка. Не закрыто: регламент биометрии, сроки хранения и восстановление, порядок для удалённых студентов, отказ сотрудника |

| 2026-12-22 | H04 | PASS (автоматические проверки, PAD — заглушка) | HYB-04: `browser_hybrid.py` в Chromium без сети, два сценария от входа до выхода. Сервер (настоящие YuNet и SFace, PAD-заглушка): один снимок до допуска, дальше только JSON. Сотрудник: снимков нет, камера на шаге не включалась. В обоих: сверка на устройстве шла (3 `MATCH`, 0 `MISMATCH`), после закрытия браузера и перезагрузки — `IDENTITY_UNAVAILABLE` без нового шаблона и без серверной сверки, обрыв сети без дублей ответов и событий, в хранилище браузера шаблона и очередей нет. `browser_local_only.py` — без регрессии. Backend SQLite: 812 passed, 9 skipped; затронутые тесты на MySQL 8.4: 81 passed; web: lint, typecheck, 79 файлов / 454 теста, сборка. Не проверялось: реальные камеры и устройства, другой человек перед камерой в браузерном прогоне (только unit-тесты), точность (HYB-07) |
| 2026-12-22 | H05 | PASS (автоматические проверки) | HYB-05: `test_hybrid_monitoring.py` (12 тестов) — источник и время подтверждения личности в трёх профилях одинаковы в A05, мониторе, разборе и отчёте; без видео нет ложных `CHECK_GAPS` и `MANUAL_REVIEW`; пропуск номера события — отдельный вопрос; повторная сверка документа не допускает к старту и не меняет риск; решение и апелляция сохраняются; чужие попытки недоступны. `browser_proctor.py` в Chromium: экраны проктора, RU/KK/EN. `browser_hybrid.py` и `browser_local_only.py` без регрессии. SQLite: 824 passed, 9 skipped; затронутые тесты на MySQL 8.4: 92 passed; web: 80 файлов / 459 тестов, сборка. С реальными прокторами не проверялось; название `LOCAL_DEVICE_VERIFIED` ждёт подтверждения |
| 2026-12-22 | H06 | PASS на закрытом стенде | HYB-06, коммит `009b168`: `stand_network.py` — настоящие шлюз, TLS, API, MySQL, Redis и MinIO в изолированной сети, 3 прогона. `HYBRID_IDENTITY`: до допуска одна проба 75 238 байт (со сверкой сотрудником — ноль), после допуска 0 байт медиа, 0 WebRTC, 0 объектов. `LOCAL_ONLY`: 0 байт медиа во всех фазах. HAR, журналы и пакеты сходятся; 833 запроса старого клиента отклонены; ответы пережили обрыв, паузу и перезапуск API. Исправлены временный файл со снимком на шлюзе и 502 вместо отказа. SQLite: 832 passed, 9 skipped; Chromium без сети: 3 passed. Отчёт и границы — [network-acceptance.md](network-acceptance.md). На пилотном адресе не проверялось, PAD — заглушка |

Закрыты расхождения G4–G7, G9, G10 и G12. G3 закрыт частично: PAD выполняется на сервере через интерфейс
`PadEngine`, признаки живости от браузера не учитываются; сама модель — HYB-07. G8 закрыт для
новых эталонов (HYB-03, очная регистрация); эталоны, снятые студентом, помечены `source = NULL` и для
серверного допуска не годятся.

## 6. Как повторить

```bash
# backend
.venv/bin/ruff check apps/api && .venv/bin/ruff format --check apps/api
.venv/bin/python -m pytest -q -p no:cacheprovider apps/api
TEST_DATABASE_URL=mysql+asyncmy://root:<pw>@127.0.0.1:<port>/proctoring_test \
  .venv/bin/python -m pytest -q -p no:cacheprovider apps/api
# web (lint и typecheck — на хосте; unit-тесты и сборка — Node 22)
cd apps/web && npm run lint && npm run typecheck
docker run --rm --network none -v "$PWD":/w -w /w node:22-bookworm-slim \
  sh -c "npx vitest run && npm run build"
```
