# Дизайн-система (apps/web + @proctoring/ui)

Визуальный язык платформы: казахстанская айдентика — **көк** (небесная синева) как основной цвет, **алтын** (золото) в орнаменте, тонкий декоративный слой **ою-өрнек**. Требования доступности из ТЗ §27 обязательны: контраст AA, видимый фокус, клавиатурная навигация, поддержка `prefers-reduced-motion`, режим повышенного контраста, три языка (ru/kk/en).

## 1. Токены (`packages/ui/src/tokens.css`)

Только переменные, никакого хардкода цветов в компонентах.

| Группа | Переменные |
|---|---|
| Поверхности | `--bg`, `--surface`, `--surface-2`, `--surface-3`, `--surface-inset` |
| Текст | `--text`, `--text-strong`, `--muted`, `--muted-2` |
| Границы | `--border`, `--border-strong` |
| Бренд | `--primary`, `--primary-hover`, `--primary-contrast`, `--primary-soft`, `--primary-line` |
| Орнамент | `--gold`, `--gold-text`, `--ornament`, `--ornament-opacity` |
| Семантика | `--success`, `--warning`, `--danger`, `--info`, `--technical` (+ `*-soft`) |
| Риск | `--risk-low`, `--risk-medium`, `--risk-high` |
| Геометрия | `--r-xs…--r-xl`, `--r-pill`, `--s-1…--s-7` |
| Тени | `--shadow-xs`, `--shadow-sm`, `--shadow-md`, `--shadow-lg` |
| Типографика | `--font`, `--mono`, `--fs-xs…--fs-2xl` |
| Движение | `--ease`, `--ease-out`, `--dur-fast`, `--dur`, `--dur-slow` |

Темы: `[data-theme="light" | "dark" | "contrast"]` + системная по `prefers-color-scheme`. Переключатель — `ThemeSwitcher`.

## 2. Орнамент (`packages/ui/src/ornaments.css`, `shared/ui/Ornament.tsx`)

Мотивы: `koshkar` (қошқар мүйіз), `botagoz` (ботагөз), `su` (су/ирек), `tuietaban` (түйетабан), `tumar` (тұмарша).

У каждого мотива свой тайл с собственной пропорцией (`MOTIF_TILE`), поэтому в узкой ленте узор не слипается,
а геометрия совпадает с CSS-масками в `ornaments.css`. Линия толстая, с круглыми окончаниями — узор читается
и в 16 px ленты, и на баннере.

| Средство | Применение |
|---|---|
| `<BrandMark size gradient />` | знак платформы Proctoring AI: щит, лицо в рамке распознавания, узлы локального анализа (шапка, вход, MFA, фавикон) |
| `<KazMark size gradient />` | орнаментальный ромб ботагөз с рогами қошқар мүйіз — декоративный элемент, не знак бренда |
| `<KazRosette size rays gradient />` | розетка «күн» — крупный акцент и печать пустых состояний |
| `<Shanyrak size spinning />` | купол юрты: индикатор загрузки (вращение) |
| `<OrnamentBand motif height fade />` | лента-кант в шапках и футерах; `fade` растворяет края |
| `<OrnamentAccent size position />` | крупная полурозетка, выходящая за край блока |
| `<OrnamentCorner position />` | угловой завиток акцентных карточек (`<Card ornament />`) |
| `<OrnamentDivider />` | разделитель секций |
| `<OrnamentSeal />` | пустые состояния (`EmptyState` уже использует) |
| `.orn-surface`, `.orn-hero`, `.orn-side` | фоновые текстуры (маска, цвет из темы) |
| `.orn-band-top/-bottom`, `.orn-wave-bottom` | орнаментальные канты блоков |

**Правило:** орнамент всегда декоративен — `aria-hidden`, `pointer-events: none`, не снижает контраст текста, в контрастной теме скрывается.

**Где применяется.** Орнамент — точечный акцент, а не фоновая текстура. Внутри приложения он остаётся только у печати пустых состояний (`OrnamentSeal`), у разделителей на шагах экзамена (`OrnamentDivider`) и у индикатора загрузки (`Shanyrak`); знак платформы в шапке — не орнамент, а `BrandMark`. Фоновые слои `.orn-page`, `.orn-rail`, `.orn-hero`, `.orn-surface` и канты `.orn-band-*` используются только на экранах входа и MFA. Цвет внутренним страницам дают Hero-градиент (`--hero-from/--hero-to/--hero-text/--hero-glow`, свои значения в каждой теме), цветные полосы плиток `Stat`, тонированные шапки карточек и активный пункт меню — не узор.

## 3. Компоненты (`apps/web/src/shared/ui`)

| Компонент | Назначение |
|---|---|
| `Button` | `variant` primary/secondary/danger/ghost/success, `size` sm/md/lg, `icon`/`iconRight`, `loading`, `block` |
| `Segmented` | компактный переключатель режимов |
| `Card` | `title`, `icon`, `actions`, `footer`, `tone`, `ornament`, `interactive` |
| `PageHeader` | заголовок страницы (+`breadcrumbs`) |
| `Hero` | панель раздела с орнаментальным фоном |
| `Stat` | KPI-плитка (`value`, `label`, `hint`, `icon`, `tone`) |
| `EmptyState` | пустое состояние с орнаментальной печатью |
| `Table` | таблица со sticky-шапкой и hover |
| `Tabs`, `Modal`, `Field`, `Alert`, `Badge` | базовые элементы |
| `Icon` | линейные иконки 24×24 (`IconName`) |
| `Spinner` | вращающийся шаңырақ |
| `Skeleton`, `TableSkeleton`, `CardsSkeleton` | загрузка вместо пустого экрана |
| `Toast` (`useToast`) | уведомления об успехе/ошибке действия |
| `ProgressRing`, `ProgressBar` | таймер, доля выполнения |
| `RiskMeter`, `RiskExplanation`, `RiskTimelineChart` | риск и его объяснение (ТЗ §15) |
| `BarChart`, `SessionTimeline` | статистика и лента событий |
| `CommandPalette` (`useCommandPalette`) | Ctrl+K навигация |
| `ThemeSwitcher`, `LanguageSwitcher` | тема и язык |

## 4. Правила вёрстки

- Сетки: `.grid.grid--2` (карточки), `.grid--3`, `.grid--stats` (KPI). Утилиты `.row .gap .wrap .between`, `.stack`.
- Каждая страница начинается с `PageHeader` либо `Hero`; действия — в `actions`.
- Загрузка: `Skeleton`/`TableSkeleton` для первой отрисовки, `Spinner` — только для полноэкранной.
- Пусто: `EmptyState` с понятным следующим шагом (`action`).
- Результат действия: `useToast()` вместо инлайновых «Сохранено».
- Ошибки: `Alert kind="error"` с сообщением из `ApiError`, текст по-русски и нейтрально.
- Все строки — через `t('ns:key')`; словарь фичи в `features/<name>/locales/{ru,kk,en}.json`, регистрация `registerBundle`.
- Никаких инлайновых цветов: только токены. Инлайн-стили допустимы для размеров/сеток.

## 5. Доступность

- Иконка без подписи → `aria-label` на кнопке.
- Интерактив — `<button>`/`<a>`, не `div` с `onClick`.
- Модальные окна: `role="dialog"`, `aria-modal`, Esc, возврат фокуса.
- Таблицы: `<th scope="col">`, для графиков — скрытая таблица или `aria-label`.
- Проверка: `npx eslint src`, `npx tsc --noEmit -p apps/web/tsconfig.json`, `npx vitest run`.
