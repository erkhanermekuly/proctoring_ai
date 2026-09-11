# E2E (Playwright)

Сценарии ТЗ §29: login, system check, exam, events, reconnect, finish; консоль проктора с review.

```bash
docker compose --env-file .env -f infra/docker/compose.yml up -d --build   # стек
npm install                                                                  # workspaces
cd tests/e2e && npx playwright install chromium
BASE_URL=http://localhost:8080 npx playwright test
```

Chromium запускается с фейковыми камерой/микрофоном (`--use-fake-device-for-media-stream`) и автовыбором источника экрана, поэтому тесты проходят без реальных устройств. AI-детекторы в E2E не проверяются (нет моделей); события отправляются через API так, как их формирует `@proctoring/client-ai`.

## Запуск без системных зависимостей браузера (Docker)

Если на хосте нет библиотек для Chromium (или Node < 20), используйте официальный образ Playwright той же версии, что и `@playwright/test` (1.47.2):

```bash
docker run --rm --network host -v "$PWD:/work" -w /work/tests/e2e \
  -e BASE_URL=http://localhost:8080 -e HOME=/tmp \
  mcr.microsoft.com/playwright:v1.47.2-jammy npx playwright test --reporter=list
```
