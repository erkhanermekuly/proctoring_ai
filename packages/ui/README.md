# @proctoring/ui

Дизайн-токены (CSS custom properties) для всех интерфейсов платформы: цвета с контрастом ≥ 4.5:1, светлая/тёмная тема (`data-theme` или `prefers-color-scheme`), радиусы, тени, шрифты. Подключение: `import '@proctoring/ui/tokens.css'`.

Компоненты приложения (Button, Field, Alert, Modal, Table, Badge, Tabs, RiskMeter и др.) находятся в `apps/web/src/shared/ui` и используют эти токены; при появлении второго фронтенда (например, SEB-shell или white-label SaaS) компоненты выносятся сюда.
