import { BrandMark, BrandName } from "../components/BrandLogo";
import { SectionHub } from "../components/SectionHub";
import type { NavItem } from "../components/Shell";
import { Icon } from "./icons/Icon";
import { FILLED_ICON_NAMES, ICON_NAMES } from "./icons/paths";
import { HandsScene } from "./illustration/Hands";
import { OrnDiamond, OrnFrieze, OrnRosette, OrnRule } from "./ornament/Ornament";

const HUB_ITEMS: NavItem<string>[] = [
  { id: "monitoring", icon: "monitor", label: "Мониторинг", badge: 3 },
  { id: "review", icon: "review", label: "Разбор сессий" },
  { id: "appeals", icon: "appeals", label: "Апелляции" },
  { id: "exams", icon: "exams", label: "Управление экзаменами" },
  { id: "questions", icon: "questions", label: "Банк вопросов" },
  { id: "grading", icon: "grading", label: "Проверка работ" },
  { id: "reports", icon: "analytics", label: "Аналитика" },
  { id: "ai", icon: "ai", label: "ИИ-центр" },
  { id: "users", icon: "users", label: "Пользователи" },
  { id: "policies", icon: "settings", label: "Политики" },
  { id: "audit", icon: "audit", label: "Журнал аудита" },
  { id: "account", icon: "account", label: "Учётная запись" },
];

const PALETTE: Array<[string, string]> = [
  ["ink-900", "var(--ink-900)"], ["ink-700", "var(--ink-700)"], ["ink-500", "var(--ink-500)"], ["ink-300", "var(--ink-300)"], ["ink-200", "var(--ink-200)"], ["ink-100", "var(--ink-100)"], ["ink-50", "var(--ink-50)"], ["bg", "var(--bg)"],
  ["kok-900", "var(--kok-900)"], ["kok-700", "var(--kok-700)"], ["kok-600", "var(--kok-600)"], ["kok-500", "var(--kok-500)"], ["kok-400", "var(--kok-400)"], ["kok-200", "var(--kok-200)"], ["kok-100", "var(--kok-100)"], ["kok-50", "var(--kok-50)"],
  ["altyn-700", "var(--altyn-700)"], ["altyn-600", "var(--altyn-600)"], ["altyn-500", "var(--altyn-500)"], ["altyn-400", "var(--altyn-400)"], ["altyn-300", "var(--altyn-300)"], ["altyn-200", "var(--altyn-200)"], ["altyn-100", "var(--altyn-100)"],
  ["danger", "var(--danger)"], ["danger-bg", "var(--danger-bg)"], ["success", "var(--success)"], ["success-bg", "var(--success-bg)"], ["warning", "var(--warning)"], ["warning-bg", "var(--warning-bg)"],
];

export function Gallery() {
  return (
    <main className="g-page orn-felt" style={{ fontFamily: "var(--font-sans)", color: "var(--text)" }}>
      <header className="g-head">
        <BrandMark size={56} />
        <div>
          <h1>Өрнек — дизайн-система Proctoring AI</h1>
          <p>Токены, иконки в духе SF Symbols, казахский орнамент. Галерея доступна только на dev-сервере.</p>
        </div>
      </header>

      <section className="g-section">
        <h2>Знак платформы</h2>
        <div className="g-row">
          <div className="g-sizes">
            {[16, 24, 32, 48, 72, 120].map((size) => (
              <figure key={size}>
                <BrandMark size={size} />
                <figcaption>{size}</figcaption>
              </figure>
            ))}
          </div>
          <div className="g-card" style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <BrandMark size={34} />
            <BrandName name="Proctoring AI" className="g-brand" />
          </div>
          <div className="g-dark" style={{ minHeight: 120, padding: 24 }}>
            <BrandMark size={64} />
          </div>
        </div>
      </section>

      <section className="g-section">
        <h2>Палитра</h2>
        <div className="g-swatches">
          {PALETTE.map(([name, value]) => (
            <div className="g-swatch" key={name}>
              <span style={{ background: value }} />
              <span>{name}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="g-section">
        <h2>Типографика — Google Sans</h2>
        <div className="g-card g-type">
          <p style={{ fontSize: 34, fontWeight: 600, letterSpacing: "-0.02em", lineHeight: 1.15 }}>Адал емтихан. Тыныш процесс.</p>
          <p style={{ fontSize: 28, fontWeight: 600, letterSpacing: "-0.02em" }}>Честный экзамен. Спокойный процесс.</p>
          <p style={{ fontSize: 20, fontWeight: 600 }}>Әә Ғғ Ққ Ңң Өө Ұұ Үү Һһ Іі — Қазақша, Русский, English</p>
          <p style={{ fontSize: 15 }}>Қашықтықтан емтихандарды өткізуге, бақылауға және объективті қарауға арналған қорғалған орта. Решение всегда принимает человек: один сигнал ИИ не считается доказанным нарушением.</p>
          <p style={{ fontSize: 13, color: "var(--muted)" }}>Подпись 13 px · 05.10.2026, 11:21 · ВТиПО-22-1 · 1 234 567 · <span style={{ fontFamily: "var(--font-mono)" }}>c1f2-4a9e</span></p>
        </div>
      </section>

      <section className="g-section">
        <h2>Орнамент</h2>
        <div className="g-row">
          <div className="g-card orn-corners" style={{ width: 360, minHeight: 160, display: "grid", placeItems: "center" }}>
            <OrnRule />
          </div>
          <div className="g-card" style={{ width: 360 }}>
            <OrnFrieze />
            <OrnFrieze flip />
          </div>
          <OrnRosette size={160} />
          <OrnDiamond size={40} />
          <div className="g-dark orn-carpet" style={{ width: 420 }}>
            <OrnRosette size={160} className="" />
          </div>
        </div>
      </section>


      <section className="g-section" id="hub">
        <h2>Круговой навигатор разделов</h2>
        <div className="g-card">
          <SectionHub items={HUB_ITEMS} onOpen={() => undefined} />
        </div>
      </section>

      <section className="g-section" id="illustration">
        <h2>Иллюстрация заставки</h2>
        <div className="g-intro-stage orn-carpet">
          <HandsScene />
        </div>
      </section>

      <section className="g-section" id="components">
        <h2>Компоненты</h2>
        <div className="g-card g-stack">
          <h3>Кнопки</h3>
          <div className="g-row">
            <button type="button" className="btn btn-primary"><Icon name="plus" size={18} />Добавить пользователя</button>
            <button type="button" className="secondary"><Icon name="upload" size={18} />Импорт CSV</button>
            <button type="button" className="tonal">Назначить</button>
            <button type="button" className="text-button">Подробнее</button>
            <button type="button" className="danger">Удалить</button>
            <button type="button" className="danger solid">Завершить попытку</button>
            <button type="button" className="btn btn-primary" disabled>Недоступно</button>
            <button type="button" className="btn btn-primary btn-sm">Малая</button>
            <button type="button" className="btn btn-outline-primary btn-sm active">Контур</button>
            <button type="button" className="icon-button" aria-label="Ещё"><Icon name="more" size={18} /></button>
          </div>
          <h3>Сегментированный переключатель и переключатель</h3>
          <div className="g-row">
            <div className="segmented" role="group" aria-label="Роль">
              <button type="button" aria-pressed="true">Все <span className="ap-seg-count">· 23</span></button>
              <button type="button" aria-pressed="false">Студенты <span className="ap-seg-count">· 18</span></button>
              <button type="button" aria-pressed="false">Преподаватели <span className="ap-seg-count">· 1</span></button>
            </div>
            <button type="button" role="switch" aria-checked="true" className="switch" aria-label="Включено" />
            <button type="button" role="switch" aria-checked="false" className="switch" aria-label="Выключено" />
            <div className="language-switcher" role="group" aria-label="Язык">
              <button type="button" className="active">RU</button><button type="button">KK</button><button type="button">EN</button>
            </div>
          </div>
          <h3>Поля</h3>
          <div className="g-row" style={{ alignItems: "flex-end" }}>
            <div className="field" style={{ width: 260 }}>
              <label htmlFor="g-email">Электронная почта</label>
              <input id="g-email" type="email" placeholder="name@univer.edu.kz" />
            </div>
            <div className="field" style={{ width: 220 }}>
              <label htmlFor="g-group">Группа</label>
              <select id="g-group" defaultValue="1"><option value="1">ВТиПО-22-1</option><option value="2">ВТиПО-22-2</option></select>
            </div>
            <label className="choice" style={{ width: 300 }}>
              <input type="radio" name="g-choice" defaultChecked /> <span><b>Hybrid</b><br /><small className="muted">ИИ отмечает, решает человек</small></span>
            </label>
          </div>
          <h3>Бейджи и статусы</h3>
          <div className="g-row">
            <span className="badge"><Icon name="check" size={14} strokeWidth={2.2} /> Активен</span>
            <span className="badge info"><Icon name="clock" size={14} strokeWidth={2.2} /> В процессе</span>
            <span className="badge outline">Студент</span>
            <span className="badge neutral"><Icon name="minusCircle" size={14} strokeWidth={2.2} /> Завершена</span>
            <span className="badge danger"><Icon name="stop" size={14} strokeWidth={2.2} /> Прервана</span>
            <span className="badge risk-att"><Icon name="warning" size={14} strokeWidth={2.2} /> Внимание</span>
            <span className="avatar">АН</span>
          </div>
          <h3>Уведомления</h3>
          <div className="alert info"><span className="alert-icon"><Icon name="info" size={20} variant="fill" /></span><div className="alert-body">Сеанс восстановлен. Ответы, сохранённые на устройстве, отправлены на сервер.</div></div>
          <div className="alert success"><span className="alert-icon"><Icon name="checkCircle" size={20} variant="fill" /></span><div className="alert-body">Экзамен опубликован.</div></div>
          <div className="alert warning"><span className="alert-icon"><Icon name="warning" size={20} variant="fill" /></span><div className="alert-body">Связь потеряна. Ответы сохраняются на устройстве и будут отправлены после восстановления.</div></div>
          <div className="alert error"><span className="alert-icon"><Icon name="xCircle" size={20} variant="fill" /></span><div className="alert-body">Организация, электронная почта или пароль указаны неверно.</div></div>
          <h3>Таблица</h3>
          <div className="table-scroll">
            <table>
              <thead><tr><th>Экзамен</th><th>Окно доступа</th><th>Длительность</th><th>Статус</th><th /></tr></thead>
              <tbody>
                <tr><td><b>Базы данных · Итоговый экзамен</b><small>ВТиПО-22-1 · 24 вопроса</small></td><td>30.09, 05:26 — 08:11</td><td>90 мин</td><td><span className="badge"><Icon name="check" size={14} strokeWidth={2.2} /> Опубликован</span></td><td><button type="button" className="secondary small">Открыть</button></td></tr>
                <tr><td><b>Алгоритмы · Рубежный контроль</b><small>ВТиПО-22-2 · 16 вопросов</small></td><td>02.10, 09:00 — 10:30</td><td>60 мин</td><td><span className="badge neutral"><Icon name="circle" size={14} strokeWidth={2.2} /> Черновик</span></td><td><button type="button" className="secondary small">Открыть</button></td></tr>
              </tbody>
            </table>
          </div>
          <h3>Прогресс и KPI</h3>
          <div className="g-row">
            <div className="progress" style={{ width: 240 }}><span style={{ width: "62%" }} /></div>
            <div className="kpi" style={{ width: 280 }}><span className="kpi-icon"><Icon name="users" size={22} variant="fill" /></span><div className="kpi-body"><span className="kpi-label">Онлайн сейчас</span><div className="kpi-value"><strong>18</strong><span>из 24</span></div></div></div>
            <span className="spinner" />
          </div>
        </div>
      </section>

      <section className="g-section">
        <h2>Иконки ({ICON_NAMES.length}) — контур и заливка</h2>
        <div className="g-icons">
          {ICON_NAMES.map((name) => (
            <div className="g-icon" key={name}>
              <div>
                <Icon name={name} size={24} />
                <Icon name={name} size={24} variant="fill" className={FILLED_ICON_NAMES.includes(name) ? "accent" : ""} />
                <Icon name={name} size={16} />
              </div>
              <span>{name}</span>
            </div>
          ))}
        </div>
      </section>
    </main>
  );
}

