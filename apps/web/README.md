# apps/web — React 18 + TypeScript + Vite

Интерфейсы студента (§7), преподавателя (§8), проктора (§9), комиссии (§4) и администратора (§10); i18n ru/kk/en (§27).

```bash
npm install                      # из корня монорепозитория (workspaces)
npm run dev --workspace apps/web # http://localhost:5173, API proxy → http://localhost:8010 (VITE_DEV_API_TARGET)
npm run typecheck --workspace apps/web && npm run lint --workspace apps/web && npm test --workspace apps/web
npm run build --workspace apps/web  # dist/ → nginx (apps/web/Dockerfile)
```

Структура: `src/app` (auth, layout, роутер), `src/shared` (api-клиент с refresh, WS-клиент, i18n, UI-кит, хуки), `src/features/{student,teacher,proctor,committee,admin}` (страницы, локали, API-модули, тесты). Экзаменационный поток студента — `features/student/exam` (IndexedDB autosave, heartbeat, WS time sync, интеграция `@proctoring/client-ai` через `proctoringAdapter.ts`).
