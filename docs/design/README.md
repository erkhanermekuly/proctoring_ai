# Оформление: IBM Carbon

Интерфейс Proctoring AI оформлен по [IBM Carbon Design System](https://carbondesignsystem.com/)
v11: тема **White** для рабочей области, **Gray 100** для шапки и бокового меню (как UI Shell),
шрифт IBM Plex Sans, сетка 2x, прямые углы. Пакеты Carbon в проект не подключены: значения
токенов перенесены в CSS вручную, разметка страниц и логика не менялись. Исходники —
`apps/web/src/design/`, живая галерея — `design.html` на dev-сервере (`npm run dev` →
`http://localhost:5173/design.html`; в production-сборку страница не попадает).

До редизайна использовалась собственная система «Өрнек» (казахский орнамент, золото, заставка);
точка возврата — git-тег `pre-carbon-redesign-2026-10-20`.

## Принципы

1. **Как в Carbon.** Цвет действия один — Blue 60 `#0f62fe`; поверхности различаются слоями
   (`background` → `layer-01` → `layer-02`), а не тенями; радиус 0, кроме тегов (pill 24 px).
2. **Статусы — словом и иконкой**, не только цветом (WCAG 2.1 AA, ТЗ §27). Пары «текст —
   подложка» взяты из тем Carbon и проходят AA.
3. **Казахский текст — первоклассный.** IBM Plex Sans (OFL) с подмножеством cyrillic-ext
   покрывает Әә Ғғ Ққ Ңң Өө Ұұ Үү Һһ Іі; все строки интерфейса — в `locales/{ru,kk,en}`.
4. **Без внешних CDN** (ADR-001): шрифт и иконки — в репозитории.

## Слои и файлы

| Файл | Что внутри |
|---|---|
| `design/fonts.css` | `@font-face` IBM Plex Sans 300/400/600 (latin, latin-ext, cyrillic, cyrillic-ext), файлы в `styles/fonts/` |
| `design/tokens.css` | прежние шкалы и роли (`--ink-*`, `--kok-*`, `--text`, `--accent`, `--surface`…); на них ссылаются стили страниц |
| `design/base.css` | сброс, типографика, фокус, служебные классы (`.sr-only`, `.eyebrow`, `.muted`) |
| `design/components.css` | базовая геометрия компонентов (кнопки, поля, бейджи, карточки, таблицы, диалоги, вкладки) |
| `design/carbon.css` | **последний слой**: токены Carbon `--cds-*` (White) и `--cds-g100-*` (Gray 100), переназначение прежних ролей на них и оформление компонентов по Carbon |
| `design/icons/` | `paths.ts` — контуры (`OUTLINE`) и заливки (`FILL`), `Icon.tsx` — компонент; `components/Icon.tsx` реэкспортирует его |
| `design/index.css` | порядок подключения: fonts → tokens → base → components → carbon |
| `styles/shell.css` | UI Shell: шапка 48 px и боковое меню 256 px (Gray 100), рабочая область |
| `styles/login-split.css` | вход: панель Gray 100 с сеткой 32 px и белая колонка с формой 400 px |
| `design/Gallery.tsx`, `design.html` | галерея: знак, токены цвета, типографика, компоненты, все иконки |

Правила в `carbon.css` начинаются с `html`, чтобы перебить стили страниц без `!important`.
Новые стили страниц пишутся на токенах `--cds-*` (или прежних ролях, которые на них указывают);
литеральные цвета — только белый и чёрный на видео.

## Токены цвета (White / Gray 100)

| Токен | White (`--cds-*`) | Gray 100 (`--cds-g100-*`) | Назначение |
|---|---|---|---|
| `background` | `#ffffff` | `#161616` | фон страницы / шапки и меню |
| `layer-01` | `#f4f4f4` | `#262626` | плитки, карточки, поля |
| `layer-02` | `#ffffff` | — | поля и вложенные плитки внутри `layer-01` |
| `layer-selected-01` | `#e0e0e0` | `#393939` | выбранная строка, активный пункт меню |
| `border-subtle-00` | `#e0e0e0` | — | разделители |
| `border-strong-01` | `#8d8d8d` | — | нижняя граница полей |
| `text-primary` / `text-secondary` | `#161616` / `#525252` | `#f4f4f4` / `#c6c6c6` | текст |
| `interactive` / `focus` | `#0f62fe` / `#0f62fe` | `#4589ff` (border-interactive) / `#ffffff` | кнопки, ссылки, фокус |
| `support-error` / `-success` / `-warning` / `-info` | `#da1e28` / `#24a148` / `#f1c21b` / `#0043ce` | `#fa4d56` (error), `#4589ff` (info) | уведомления, ошибки форм |

Полный список — в начале `design/carbon.css`.

Прежние роли (`--text`, `--muted`, `--surface`, `--line`, `--accent`, `--focus`, `--danger`…)
и шкалы (`--kok-*`, `--ink-*`, `--indigo-*`) указывают на токены Carbon, поэтому стили страниц
переписывать не пришлось. `--radius-*` = 0, тени отключены.

## Типографика

IBM Plex Sans, productive type set: заголовок страницы — heading-05 (32/40, 400), h2 — 28/36,
h3 — 20/28, h4 — heading-02 (16/24, 600), основной текст — body-01 (14/20, трекинг 0,16 px),
подписи полей и надзаголовки — label-01 (12/16, 0,32 px). Крупные числа в плитках — 32/40
или 42/50, начертание 300. Цифры табличные (`tabular-nums`).

## Компоненты

Классы остались прежними:

- **Кнопки** (`.btn .btn-primary`, `.secondary`, `.tonal`, `.text-button`, `button.danger`) —
  как `cds--btn`: текст слева, иконка справа, высота 48 px (`.btn-sm` 32, `.btn-lg` 64),
  варианты primary / secondary / tertiary / ghost / danger.
- **Поля** (`.field` + `input/select/textarea`) — 40 px, фон `field-01`, нижняя граница
  `border-strong`, фокус — рамка 2 px `focus`; внутри карточек — `field-02`.
- **Content switcher** — `.segmented`; **toggle** — `.switch`; **теги** — `.badge` (pill 24 px).
- **Inline notification** — `.alert` (`.info`, `.success`, `.warning`, `.error`): полоса слева
  и иконка статуса.
- **Плитки** — `.content-card`, `.card`, `.ap-card`, `.metric`: `layer-01` без рамки;
  `.metric-grid` — плитки через 1 px, первая акцентная — Gray 100.
- **Data table** — заголовок `#e0e0e0` 48 px, строки `layer-01`.
- **Tabs** — `.ap-tabs`, `.tabs`; **loading** — `.cds-loading` (экран загрузки);
  **empty state** — иконка 40 px и текст.

## UI Shell

Шапка (`.topbar`, 48 px, Gray 100) на всю ширину: кнопка меню, знак и название платформы,
путь «раздел / страница», переключатель языка. Боковое меню (256 px, Gray 100): пункты 32 px,
активный — `layer-selected` и полоса 3 px `#4589ff` слева; в свёрнутом виде и на экранах
≤ 1100 px — иконочная колонка 48 px. На экранах ≤ 700 px путь в шапке скрыт.

Знак платформы (`components/BrandLogo.tsx`, `public/favicon.svg`) — плоский ботагөз в
`currentColor`.

## Иконки

`<Icon name="monitor" size={20} />` — контур; `variant="fill"` — заливка (активный пункт
меню). Толщина штриха подбирается под размер (`opticalStroke`); `strokeWidth` переопределяет
её. Новая иконка: добавить контур в `OUTLINE` (и при необходимости заливку в `FILL`),
проверить в галерее на 16, 20 и 32 px.

## Движение

`--cds-duration-fast` 70 ms для наведения, переход вход → приложение — затухание формы
(`auth-leave`, 240 ms) и появление каркаса (`app-enter`, 240 ms). При
`prefers-reduced-motion` анимации отключены.

## Оформление пользователя

Пресеты фона из `lib/appearance.ts` сохраняются в браузере, но в теме Carbon на вид не
влияют: фон всегда White, панели непрозрачные (см. начало `design/carbon.css`).

## Проверка

`npm run lint && npm run typecheck && npm test && npm run build` в `apps/web`. Визуально —
галерея `design.html` и экраны приложения.
