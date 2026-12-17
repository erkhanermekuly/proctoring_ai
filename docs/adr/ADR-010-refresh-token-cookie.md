# ADR-010: refresh-токен в HttpOnly cookie, access-токен в памяти

- Статус: принято
- Дата: 2026-09-29
- Номер: до 2026-09-29 решение называлось ADR-005 (файл `ADR-005-refresh-token-cookie.md`);
  перенумеровано, потому что ТЗ §36 закрепляет номера ADR-001…ADR-008 за другими решениями.
- Основание: раздел ТЗ о безопасности (short-lived access tokens с refresh rotation, при cookie-auth — HttpOnly, Secure, SameSite и CSRF-защита)

## Контекст

Клиент хранил обе части пары токенов в `sessionStorage` и не использовал refresh-токен: через 15 минут экзамена все запросы получали 401, а любая XSS-уязвимость уносила refresh-токен на семь дней.

## Решение

- `POST /auth/login` и `POST /auth/refresh` устанавливают cookie `proctoring_refresh` (`HttpOnly`, `SameSite=Strict`, `Path=/api/v1/auth`, `Secure` вне development). ~~Тело ответа по-прежнему содержит `refresh_token` для не-браузерных клиентов и тестов, но браузерный клиент его не сохраняет.~~ Уточнено в фазе B: refresh-токен в теле ответа больше не возвращается (см. ниже).
- Access-токен живёт только в памяти вкладки; при 401 клиент один раз вызывает `/auth/refresh` (с заголовком `X-Requested-With: XMLHttpRequest`, который кросс-сайтовая форма поставить не может) и повторяет запрос. Обновление между вкладками сериализуется через `navigator.locks`.
- Ротация защищена условным `UPDATE ... WHERE used_at IS NULL`: из параллельных запросов с одним токеном успешен ровно один, повторное использование отзывает всю семью.
- `POST /auth/logout` отзывает семью на сервере и очищает cookie.

## Последствия

Перезагрузка страницы восстанавливает сеанс через cookie без повторного ввода пароля. Access-токен нельзя получить из хранилища браузера; компрометация возможна только через активную XSS во время сеанса, поэтому CSP в nginx остаётся обязательной. Долгоживущие WebSocket-соединения перепроверяют токен и закрываются кодом 4401 по его истечении — клиент переподключается с новым access-токеном.

## Уточнения после принятия (фаза B, 2026-09-29)

Реализация — `apps/api/app/auth_api.py`, `apps/api/app/accounts.py`, `apps/api/app/security.py`,
`apps/api/app/token_denylist.py`, клиент — `apps/web/src/api.ts`.

- **Refresh-токен только в cookie.** `TokenResponse` содержит `access_token`, `token_type`,
  `expires_in`, `setup_required`, `access_expires_at`, `refresh_expires_at`; refresh-токена в JSON
  нет — XSS не получает долгоживущий секрет. `expires_in` (секунды от момента ответа) позволяет
  клиенту планировать обновление по собственным часам, даже если часы ПК сбиты. Тело `{refresh_token}` в `POST /auth/refresh` и `/auth/logout` по-прежнему
  принимается от API-клиентов, но новый токен они получают тоже только в `Set-Cookie`.
- **Маркер сеанса.** Вместе с refresh-cookie ставится не-HttpOnly cookie `proctoring_session=1` без
  секрета (`Path=/`, `SameSite=Strict`): SPA по нему понимает, что refresh-cookie есть, и не делает
  заведомо неудачный `/auth/refresh` при открытии страницы анонимом.
- **Второй фактор.** Если у пользователя включена MFA (TOTP), `POST /auth/login` не выдаёт токены и
  cookie, а возвращает `mfa_required` и одноразовый `mfa_token` (JWT типа `mfa`, 5 минут, не более
  5 попыток на токен); токены выдаёт `POST /auth/mfa/verify` (код TOTP ±1 шаг или код
  восстановления; повтор кода в том же шаге отклоняется). Для ролей из `MFA_REQUIRED_ROLES`
  (по умолчанию `ADMINISTRATOR`, `EXAM_COMMITTEE`) без подключённой MFA все эндпоинты, кроме
  `/auth/*` и `/account/*`, отвечают 403 `MFA_ENROLLMENT_REQUIRED`; при временном пароле —
  403 `PASSWORD_CHANGE_REQUIRED`.
- **Отзыв access-токена при logout.** Access-токен из заголовка `Authorization` попадает в denylist
  Redis до истечения срока (`denylist:access:{jti}`). Если Redis недоступен, отзыв выполняется через
  БД: `users.token_version += 1` — завершаются все сеансы пользователя. Проверка denylist при
  недоступном Redis — fail-open (локальный список процесса продолжает работать), чтобы авария Redis
  не остановила идущие экзамены; остаточный риск описан в `docs/security/threat-model.md`.
- **Лимиты.** `POST /auth/refresh` — 60 запросов в минуту на пару «IP + cookie»; вход — лимит на
  учётную запись и отдельный лимит неудачных попыток с IP (`apps/api/app/rate_limit.py`,
  `apps/api/app/auth_api.py`).
- **Инвалидация.** Смена ролей, пароля, блокировка пользователя, сброс MFA и деактивация
  организации делают выданные токены недействительными (проверка `token_version`, статуса
  пользователя и `organizations.is_active` при каждом запросе и при refresh).
- **Очистка таблицы.** Каждая ротация создаёт строку `refresh_tokens`; строки, истёкшие более суток
  назад, удаляет worker (`refresh_tokens_purged`, `apps/api/app/token_retention.py`, до 1000 за
  цикл, индекс `ix_refresh_tokens_expires`). Истёкший токен отклоняется ещё при проверке `exp`
  JWT, поэтому строка ему уже не нужна.

Связанные документы: [../security/threat-model.md](../security/threat-model.md),
[../architecture/c4.md](../architecture/c4.md) (поток 4.1).
