# E2E-сценарии (Playwright), фаза B

Сквозные тесты ТЗ §29 («Playwright: login, system check, exam, events, reconnect, finish») и
UI фазы B: настоящий UI (`apps/web`) + настоящий API (`apps/api`) + MySQL/Redis/MinIO + worker
за TLS-шлюзом, Chromium с поддельными камерой и микрофоном.

## Что проверяется

| Спека | Сценарий |
|---|---|
| `00-setup` | стек по HTTPS (доверенный dev-CA, 301 с HTTP, HSTS, CSP, `isSecureContext`, `getUserMedia`); **первый вход bootstrap-администратора в UI**: смена временного пароля → подключение TOTP (секрет со страницы, код RFC 6238) → коды восстановления; Y4M-клипы камеры и WebM-клип для evidence |
| `01-admin-users` | группа и пользователи в UI (форма «Add user», преподаватель и студент с временным паролем), остальные роли — API; 403 `PASSWORD_CHANGE_REQUIRED`; участники группы; переименование/удаление группы; блокировка/разблокировка, смена ролей, сброс пароля (через меню строки «Actions: …»; диалог временного пароля) и первый вход после сброса (у студента — ещё эталонное фото лица); импорт CSV (проверка + импорт + файл учётных данных); фильтры журнала аудита |
| `02-admin-policies` | полная форма политики (режим и чувствительность ИИ — группы радиокнопок, детекторы, полноэкранный режим, копирование, офлайн, хранение), версии, активация/деактивация; CUSTOM с весами сигналов (`GET /policies/risk-defaults`); политики для следующих спек: офлайн TERMINATE (1 мин) и PAUSE, режим «Review of recordings», детектор «Browser and screen» выключен; 422 `POLICY_SETTINGS_INVALID`; интеграции (SSRF, секрет не возвращается, нет «фальшивой» синхронизации) |
| `03-account` | первый вход преподавателя и студента со сменой временного пароля (слабый/несовпадающий пароль отклоняется; студент затем снимает эталонное фото лица); член комиссии: принудительное подключение MFA, неверный код, вход по коду восстановления (повтор запрещён); страница «Аккаунт»: смена пароля (другие сеансы завершаются), включение/перевыпуск кодов/отключение MFA |
| `04-teacher-authoring` | банк вопросов (раздел администратора, банк преподавателя): 10 типов в редакторе (канонические форматы, MATCHING с целями), картинка к вопросу через `/api/v1/media`, дубль/удаление/восстановление, экспорт JSON и импорт с предпросмотром ошибок; экзамен в UI по шагам «Basics → Proctoring rules → Assignments → Publication»: `EXAM_NOT_READY` без вопросов → вопросы из банка → публикация; назначение группы, приспособления (+15 мин, отключённый детектор), персонал (проктор; преподаватель как проктор экзамена через «Search among accounts»); сотрудник-PROCTOR видит экзамен только для просмотра (403 `EXAM_MANAGE_FORBIDDEN`); студент видит доп. время на экране правил |
| `05-student-exam` | «Начать» → экран правил → согласие → проверка оборудования → снимок личности с проверкой движения (таймаут → «Продолжить без проверки движения») → полноэкранный старт → все 10 типов (MATCHING по индексам, загрузка файла) → «Clear the answer» → события → офлайн/онлайн → > 2 времён жизни access-токена (refresh только cookie) → WS `exam.time_sync` после `auth.ok` → reload → вторая вкладка (Web Lock) → очередь IndexedDB после закрытия вкладки → конфликт версий → сдача → «Мои результаты»; автооценка 7/11 |
| `06-student-phone` | камера с телефоном: `PHONE_DETECTED` → evidence (ссылка на серверный id события) → инцидент; evidence при недоступном `/events` |
| `07-student-edge` | экран повтора при 5xx/сетевой ошибке/429 на восстановлении сессии; «AI: Not used in this exam» без камеры; правка во время autosave; часы клиента +3 мин; потеря сети > 45 с (TEMP_OFFLINE); политика «завершить после 1 мин офлайн» (правила с доп. временем и строкой «If the connection is lost» на шаге готовности); **PAUSE**: без автосдачи офлайн, дедлайн продлён на время офлайна, аудит `session.resumed`; детектор «Browser and screen» выключен → нет событий вкладки/фокуса; автосдача клиентом в 00:00; **автосдача worker'ом** брошенной попытки |
| `08-proctor-monitoring` | монитор в виде списка («List», по умолчанию — видеостена) и разбор попытки: технические инциденты отдельно, факторы риска, подтверждение инцидента, фото личности через `/api/v1/media` и верификация, воспроизведение evidence в странице (Range 206); **«Session review»**: очередь (фильтры состояния и экзамена) → разбор попытки → «Mark as inconclusive» → фильтр «Inconclusive» → повторное решение «False positive»; **live**: «Live now» (`GET /proctor/live`, экзамены — кнопки-чипы), отклонение фото → студент переснимает, сообщение → «Got it» → отметка о прочтении, ручной инцидент (отрицательный sequence), эскалация в комиссию (из панели монитора «Open review» → разбор сессии → «Escalate»), офлайн → TEMP_OFFLINE/IN_PROGRESS у проктора и сообщение, отправленное во время разрыва, после переподключения, завершение с причиной; **Review of recordings**: 409 `LIVE_PROCTORING_DISABLED` / `REVIEW_AFTER_EXAM` во время попытки, UI без живых действий, решение после сдачи |
| `09-teacher-grading-reports` | очередь проверки (раздел администратора), оценки с комментариями (запятая в дробях), файл ответа, изменение автоматической оценки (200); раздел «Analytics» (бывш. «Reports», экзамен — фильтр вверху страницы): статистика экзамена, отчёт по сессии (статус личности, причина завершения), CSV с колонками `identity_status`, `termination_reason`; «Reopen attempt» → студент продолжает ту же попытку → повторная сдача и проверка (аудит `session.reopened`, 403 для персонала-PROCTOR); комиссия: экзамены только для просмотра, назначения без изменений, отчёты доступны |
| `10-results-appeals` | «Мои результаты» для HIDDEN / AFTER_GRADING / IMMEDIATE до и после оценивания; апелляция студента → комиссия (вход с MFA) удовлетворяет; комиссия подтверждает эскалированный инцидент в «Session review» (фильтр «Escalated», комментарий ≥ 10 символов); разделение обязанностей (`SEPARATION_OF_DUTIES` в UI) → решение администратора |
| `11-a11y` | вход только с клавиатуры (включая код MFA), skip-link, доступные имена на всех страницах администратора (в т. ч. «Session review» и «AI centre»), экзамен с клавиатуры, фокус в диалоге сдачи |
| `12-api-contracts` | refresh-cookie (HttpOnly/Secure/SameSite=Strict/Path, CSRF-заголовок, ротация и reuse), MFA (5 неверных кодов, повтор шага), лимит входа 429 `RATE_LIMITED` + Retry-After, коды 404, `Z` во времени, X-Correlation-Id, форматы ответов (422 `ANSWER_INVALID`), загрузка файла ответа (415/422/повтор 200), повтор пакета событий, `PATCH …/review`, сигнатура evidence (415), лимиты events/autosave/uploads/мутаций администратора, `POST /media/presign` (EVIDENCE/IDENTITY, 403/404), веса CUSTOM в риске сессии |
| `13-student-screen-limits` | демонстрация экрана: проктор и преподаватель видят монитор и камеру в прямом эфире, при остановке показа — причину; один сигнал на остановку, evidence и срок хранения, «Возобновить показ экрана»; ответ > 64 КБ показан как «Не принят сервером» |

Каждый тест собирает ошибки консоли, `pageerror`, неуспешные запросы, ответы ≥ 400 и нарушения CSP
(`artifacts/issues/*.json`); uncaught-исключения и нарушения CSP делают тест красным. Находки
пишутся построчно в `artifacts/findings.jsonl`: `BUG` (дефект продукта с воспроизведением),
`GAP`, `FAIL` (упавший шаг сценария со скриншотом `artifacts/test-results/<тест>/step-<id>.png`,
требует разбора), `INFO`. Шаги «мягкие» (`softStep`, `expect.soft`): сломанный шаг фиксируется,
сценарий продолжается (при необходимости через API — `ensure*`).

## Стек

Compose-проект `proctoring-e2e` (UI и API только через TLS-шлюз `https://localhost:19443`,
`http://127.0.0.1:19080` → 301), `APP_ENV=production`, `COOKIE_SECURE=true`,
`ACCESS_TOKEN_MINUTES=2`, `MFA_REQUIRED_ROLES=ADMINISTRATOR,EXAM_COMMITTEE`. Каталог секретов
`E2E_SECRETS_DIR` содержит `admin-pass` (начальный пароль bootstrap-администратора) и
`certs/ca.crt` (dev-CA шлюза).

**TLS.** Используется *доверие к CA*, а не `ignoreHTTPSErrors`: `scripts/make-nssdb.sh` один раз
создаёт NSS-базу (`tests/e2e/.nssdb`, в `.gitignore`) с dev-CA (в образе Playwright нет
`certutil`, поэтому временный root-контейнер ставит `libnss3-tools`); раннер монтирует её в
`$HOME/.pki/nssdb`, и Chromium проверяет сертификат как обычно. Node (API-клиент тестов) доверяет
CA через `NODE_EXTRA_CA_CERTS`. `00-setup` проверяет `window.isSecureContext === true`, живые
треки `getUserMedia`, издателя/SAN сертификата и HSTS. Запасной вариант:
`E2E_EXTRA_ENV="-e E2E_IGNORE_HTTPS_ERRORS=1"` (Playwright `ignoreHTTPSErrors`).

**Администратор и MFA.** `00-setup` проходит настоящий первый вход в UI и сохраняет новый пароль,
TOTP-секрет и коды восстановления в `.state/admin.json` (файл 0600; **не удалять**, пока жив
стек — иначе администратор не сможет войти). Повторный прогон входит с сохранёнными данными.
TOTP считается в тестах (`helpers/totp.ts`, RFC 6238 HMAC-SHA1, 30 с); сервер не принимает код
уже использованного шага, поэтому последний шаг каждого секрета хранится в `.state/totp.json`, и
входы с MFA ждут следующего 30-секундного окна (≈ 30 с на вход администратора/комиссии).

## Запуск

```bash
cd /home/operator/proctoring
# один раз: зависимости (node_modules в tests/e2e)
docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
  -v "$PWD":/work -w /work/tests/e2e mcr.microsoft.com/playwright:v1.55.1-noble@sha256:2f29369043d81d6d69a815ceb80760f55e85f5020371ad06a4d996f18503ad1c npm ci

# весь набор (≈ 25 мин, строго последовательно, 1 worker); NSS-база создаётся при первом запуске
E2E_SECRETS_DIR=/path/to/e2e-secrets tests/e2e/scripts/run-docker.sh

# отдельные спеки (не раньше чем через минуту после полного набора: 12 исчерпывает лимиты) поверх пользователей/экзаменов прошлого прогона
E2E_SECRETS_DIR=... E2E_EXTRA_ENV="-e E2E_REUSE_WORLD=1" tests/e2e/scripts/run-docker.sh specs/08-proctor-monitoring.spec.ts
```

`scripts/run-docker.sh` — это обёртка над одной командой:

```bash
docker run --rm --network host --shm-size=2g --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e CI=1 -e E2E_BASE_URL=https://localhost:19443 -e E2E_HTTP_URL=http://127.0.0.1:19080 \
  -e E2E_ADMIN_PASSWORD_FILE=/e2e-secrets/admin-pass -e NODE_EXTRA_CA_CERTS=/e2e-secrets/certs/ca.crt \
  -v "$PWD":/work -v "$E2E_SECRETS_DIR":/e2e-secrets:ro -v "$PWD/tests/e2e/.nssdb":/tmp/.pki/nssdb \
  -w /work/tests/e2e mcr.microsoft.com/playwright:v1.55.1-noble@sha256:2f29369043d81d6d69a815ceb80760f55e85f5020371ad06a4d996f18503ad1c npx playwright test
```

Отчёты: `artifacts/html-report` (`npx playwright show-report artifacts/html-report`),
`artifacts/results.json`, трассы упавших тестов `artifacts/test-results/<test>/trace.zip`.
**Трассы содержат тела запросов, в том числе пароли учётных записей, вошедших в упавшем тесте
(включая администратора)** — не передавайте `artifacts/` за пределы команды; `E2E_EXTRA_ENV="-e
E2E_TRACE=off"` отключает трассы.
Проверка типов: `node ../../apps/web/node_modules/typescript/bin/tsc -p tsconfig.json`.

Переменные: `E2E_BASE_URL`, `E2E_HTTP_URL`, `E2E_ORG` (`university`), `E2E_ADMIN_EMAIL`,
`E2E_ADMIN_PASSWORD_FILE` (или `E2E_ADMIN_PASSWORD`), `E2E_USER_PASSWORD`,
`E2E_REUSE_WORLD=1` (не создавать новый набор пользователей/экзаменов), `E2E_IGNORE_HTTPS_ERRORS=1`.

## Устройство

- `fixtures.ts` — `test` со сборщиком ошибок браузера и языком UI (по умолчанию `en`).
- `helpers/api.ts` — REST-клиент: refresh только через cookie `proctoring_refresh` (+
  `X-Requested-With`), вход с MFA (`/auth/mfa/verify`), троттлинг входов по учётной записи
  (лимит API — 10 попыток в минуту на учётную запись), повтор после 429.
- `helpers/totp.ts` — TOTP и резервирование шагов; `helpers/ui.ts` — вход в UI (пароль → код →
  принудительная настройка: смена пароля, подключение MFA, коды восстановления).
- `helpers/seed.ts`, `helpers/flows.ts` — пользователи, 10 типов вопросов в канонических
  форматах, экзамены; при сбое ранних UI-сценариев недостающее создаётся через API (`ensure*`).
- `helpers/exam.ts` — шаги студента (правила, согласие, проверка, снимок с проверкой движения,
  старт, ответы по типам, сдача). Проверки перед экзаменом, попытка и её результат идут в
  «иммерсивном» режиме без боковой панели: `goTo`/`uiLogout` (`helpers/ui.ts`) сначала выходят
  из потока кнопкой «Back to exams» в его заголовке (во время идущей попытки её нет — навигация
  заблокирована); после MATCH/MANUAL_REVIEW снимка `passIdentity` нажимает «Continue to the next
  step», не дожидаясь паузы 2,5 с.
- `helpers/netlog.ts` — журнал запросов `/api/v1` и кадров WebSocket; `helpers/y4m.ts` —
  JPEG/PNG → Y4M без ffmpeg.
- Состояние прогона `.state/` (`world.json`, `tokens.json`, `logins.json`, `totp.json`,
  `admin.json`), клипы `media/`, NSS-база `.nssdb/` — всё в `.gitignore`.

Ограничения: проверка движения (liveness) с неподвижной поддельной камерой не может пройти —
проверяется ветка «таймаут → продолжить без проверки» и детали снимка; «вкладка скрыта / потеря
фокуса» вызываются синтетически, выход из полноэкранного режима — настоящий
`document.exitFullscreen()`; фейковый микрофон выдаёт тон, `VOICE_ACTIVITY` на точность не
проверяется.
