import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type { User } from "../api";
import { useServiceStatus } from "../hooks/useServiceStatus";
import { useExamMode } from "../lib/examModeContext";
import { initials } from "../lib/format";
import { Icon, type IconName } from "./Icon";
import { LanguageSwitcher } from "./LanguageSwitcher";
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
 * Application frame: white sidebar (logo, sections, services, language, user card) and the page.
 * During the student's pre-exam checks and the attempt the frame is «immersive»: the sidebar is
 * hidden and the flow draws its own header (design: «Студент: проверка и экзамен»).
 */
export function Shell<V extends string>({
  user,
  items,
  view,
  onNavigate,
  onLogout,
  children,
}: ShellProps<V>) {
  const { t } = useTranslation();
  const services = useServiceStatus();
  const examMode = useExamMode();
  const locked = examMode.active;
  const role = user.roles
    .map((item) => t(`roles.${item.code}`, { defaultValue: item.name }))
    .join(", ");

  // One element tree in both modes: switching to immersive only hides the sidebar, so the page
  // (the student's open attempt) is not remounted.
  const immersive = examMode.immersive;
  return (
    <div className={immersive ? "app-shell immersive" : "app-shell"}>
      <a className="skip-link" href="#main">
        {t("app.skipToContent")}
      </a>
      {!immersive && (
        <aside className="sidebar">
          <div className="logo">
            <span className="brand-mark" aria-hidden="true">
              <Icon name="logo" strokeWidth={2} />
            </span>
            <b>{t("app.brand")}</b>
          </div>
          <nav aria-label={t("nav.label")}>
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={view === item.id ? "active" : ""}
                aria-current={view === item.id ? "page" : undefined}
                disabled={locked && view !== item.id}
                onClick={() => onNavigate(item.id)}
              >
                <Icon name={item.icon} />
                <span className="nav-label">{item.label}</span>
                {item.badge ? (
                  <span
                    className="nav-badge"
                    aria-label={t("nav.badge", { count: item.badge })}
                  >
                    {item.badge}
                  </span>
                ) : null}
              </button>
            ))}
          </nav>
          {locked && (
            <p className="sidebar-lock" role="status">
              {t("nav.examLocked")}
            </p>
          )}
          <div className="sidebar-footer">
            <div className="sidebar-tools">
              <ServiceStatusChip status={services} />
              <LanguageSwitcher compact />
            </div>
            <div
              className="identity"
              role="group"
              aria-label={t("nav.userMenu")}
            >
              <span className="avatar" aria-hidden="true">
                {initials(user.full_name)}
              </span>
              <div className="identity-text">
                <b>{user.full_name}</b>
                <span>{role}</span>
              </div>
              <button
                type="button"
                className="logout"
                onClick={onLogout}
                disabled={locked}
                aria-label={t("nav.logout")}
                title={t("nav.logout")}
              >
                <Icon name="logout" />
              </button>
            </div>
          </div>
        </aside>
      )}
      <div className="workspace">
        <main
          id="main"
          className={immersive ? "immersive-page" : "page"}
          tabIndex={-1}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
