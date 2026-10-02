import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type { User } from "../api";
import { useServiceStatus } from "../hooks/useServiceStatus";
import { LANGUAGES } from "../i18n";
import { useExamMode } from "../lib/examModeContext";
import { initials } from "../lib/format";
import { Icon, type IconName } from "./Icon";
import { ServiceStatusChip } from "./ServiceStatusChip";

export interface NavItem<V extends string> {
  id: V;
  icon: IconName;
  label: string;
  /** Counter next to the label (e.g. sessions waiting for review); hidden when 0. */
  badge?: number;
}

interface ShellProps<V extends string> {
  user: User;
  items: NavItem<V>[];
  view: V;
  onNavigate: (view: V) => void;
  onLogout: () => void;
  children: ReactNode;
}

/**
 * Разделы меню объединены в группы только визуально: заголовок группы — подпись, а не кнопка,
 * все пункты видны и остаются теми же кнопками (права, порядок внутри группы и навигация — в App).
 * Группа показывается, если в ней хотя бы два доступных пункта; иначе пункт стоит отдельно.
 */
const GROUPS: { key: string; icon: IconName; ids: readonly string[] }[] = [
  { key: "proctoring", icon: "shield", ids: ["monitoring", "review", "appeals"] },
  { key: "exams", icon: "exams", ids: ["exams", "questions", "grading"] },
  { key: "admin", icon: "settings", ids: ["users", "policies", "audit", "integrations"] },
];

type Section<V extends string> = { group: (typeof GROUPS)[number] | null; items: NavItem<V>[] };

function sections<V extends string>(items: NavItem<V>[]): Section<V>[] {
  const result: Section<V>[] = [];
  const placed = new Set<string>();
  for (const item of items) {
    if (placed.has(item.id)) continue;
    const group = GROUPS.find((candidate) => candidate.ids.includes(item.id));
    const members = group ? items.filter((other) => group.ids.includes(other.id)) : [];
    if (group && members.length >= 2) {
      members.forEach((member) => placed.add(member.id));
      result.push({ group, items: members });
    } else {
      placed.add(item.id);
      result.push({ group: null, items: [item] });
    }
  }
  return result;
}

const COLLAPSED_KEY = "proctoring.sidebar.collapsed";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Выпадающее меню шапки: закрывается по Escape, щелчку вне него и после выбора пункта. */
function useDisclosure() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return { open, setOpen, root };
}

/**
 * Application frame: sidebar (logo, sections, services) and the top bar (section title, language,
 * user menu) around the page. During the student's pre-exam checks and the attempt the frame is
 * «immersive»: sidebar and top bar are hidden and the flow draws its own header.
 */
export function Shell<V extends string>({ user, items, view, onNavigate, onLogout, children }: ShellProps<V>) {
  const { t, i18n } = useTranslation();
  const services = useServiceStatus();
  const examMode = useExamMode();
  const locked = examMode.active;
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const language = useDisclosure();
  const account = useDisclosure();
  const languageMenuId = useId();
  const accountMenuId = useId();
  const role = user.roles.map((item) => t(`roles.${item.code}`, { defaultValue: item.name })).join(", ");
  const current = items.find((item) => item.id === view);
  const accountItem = items.find((item) => item.id === "account");
  const activeLanguage = LANGUAGES.find((code) => i18n.resolvedLanguage === code || i18n.language === code) ?? "ru";

  const toggleCollapsed = () => {
    setCollapsed((value) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, value ? "0" : "1");
      } catch {
        /* per-viewer convenience only */
      }
      return !value;
    });
  };

  const renderItem = (item: NavItem<V>, nested: boolean) => (
    <button
      key={item.id}
      type="button"
      className={`${view === item.id ? "active" : ""}${nested ? " nested" : ""}`}
      aria-current={view === item.id ? "page" : undefined}
      disabled={locked && view !== item.id}
      title={collapsed ? item.label : undefined}
      onClick={() => onNavigate(item.id)}
    >
      <Icon name={item.icon} />
      <span className="nav-label">{item.label}</span>
      {item.badge ? (
        <span className="nav-badge" aria-label={t("nav.badge", { count: item.badge })}>
          {item.badge}
        </span>
      ) : null}
    </button>
  );

  // One element tree in both modes: switching to immersive only hides the frame, so the page
  // (the student's open attempt) is not remounted.
  const immersive = examMode.immersive;
  return (
    <div className={`app-shell${immersive ? " immersive" : ""}${collapsed ? " sidebar-collapsed" : ""}`}>
      <a className="skip-link" href="#main">
        {t("app.skipToContent")}
      </a>
      {!immersive && (
        <aside className="sidebar">
          <div className="sidebar-head">
            <div className="logo">
              <span className="brand-mark" aria-hidden="true">
                <Icon name="logo" strokeWidth={2} />
              </span>
              <b>{t("app.brand")}</b>
            </div>
            <button
              type="button"
              className="sidebar-toggle"
              aria-pressed={collapsed}
              aria-label={collapsed ? t("nav.expand") : t("nav.collapse")}
              title={collapsed ? t("nav.expand") : t("nav.collapse")}
              onClick={toggleCollapsed}
            >
              <Icon name="panel" size={16} />
            </button>
          </div>
          <nav aria-label={t("nav.label")}>
            {sections(items).map((section) =>
              section.group ? (
                <div className="nav-group" key={section.group.key}>
                  <p className="nav-group-title">
                    <Icon name={section.group.icon} />
                    <span>{t(`nav.groups.${section.group.key}`)}</span>
                  </p>
                  <div className="nav-group-items">{section.items.map((item) => renderItem(item, true))}</div>
                </div>
              ) : (
                renderItem(section.items[0], false)
              ),
            )}
          </nav>
          {locked && (
            <p className="sidebar-lock" role="status">
              {t("nav.examLocked")}
            </p>
          )}
          <div className="sidebar-footer">
            <ServiceStatusChip status={services} />
          </div>
        </aside>
      )}
      <div className="workspace">
        {!immersive && (
          <header className="topbar">
            <p className="topbar-title">{current?.label ?? ""}</p>
            <div className="topbar-actions">
              <div className="topbar-menu" ref={language.root}>
                <button
                  type="button"
                  className="topbar-icon topbar-language"
                  aria-expanded={language.open}
                  aria-controls={languageMenuId}
                  aria-label={t("nav.language")}
                  title={t("nav.language")}
                  onClick={() => language.setOpen((value) => !value)}
                >
                  <Icon name="globe" size={18} />
                  <span aria-hidden="true">{activeLanguage.toUpperCase()}</span>
                </button>
                {language.open && (
                  <div className="topbar-popover" id={languageMenuId} role="group" aria-label={t("nav.language")}>
                    {LANGUAGES.map((code) => (
                      <button
                        key={code}
                        type="button"
                        lang={code}
                        aria-pressed={code === activeLanguage}
                        className={code === activeLanguage ? "active" : ""}
                        onClick={() => {
                          void i18n.changeLanguage(code);
                          language.setOpen(false);
                        }}
                      >
                        {t(`languages.${code}`)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="topbar-menu" ref={account.root}>
                <button
                  type="button"
                  className="user-menu-toggle"
                  aria-expanded={account.open}
                  aria-controls={accountMenuId}
                  aria-label={t("nav.userMenu")}
                  title={user.full_name}
                  onClick={() => account.setOpen((value) => !value)}
                >
                  <span className="avatar" aria-hidden="true">
                    {initials(user.full_name)}
                  </span>
                </button>
                {account.open && (
                  <div className="topbar-popover user-popover" id={accountMenuId} role="group" aria-label={t("nav.userMenu")}>
                    <div className="user-popover-head">
                      <b>{user.full_name}</b>
                      <span>{role}</span>
                    </div>
                    {accountItem && (
                      <button
                        type="button"
                        disabled={locked && view !== accountItem.id}
                        onClick={() => {
                          onNavigate(accountItem.id);
                          account.setOpen(false);
                        }}
                      >
                        <Icon name="account" size={18} />
                        {accountItem.label}
                      </button>
                    )}
                    <button type="button" className="logout" onClick={onLogout} disabled={locked}>
                      <Icon name="logout" size={18} />
                      {t("nav.logout")}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </header>
        )}
        <main id="main" className={immersive ? "immersive-page" : "page"} tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
