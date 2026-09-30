import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { useCurrentUser } from "../../lib/currentUser";
import { initials } from "../../lib/format";
import { Icon } from "../Icon";
import { LanguageSwitcher } from "../LanguageSwitcher";
import "../../styles/student.css";

interface StudentHeaderProps {
  title: string;
  subtitle?: ReactNode;
  /** Right side before the language switcher (runner: AI pill, timer, finish button). */
  actions?: ReactNode;
  /** «Back to the list» while the attempt is not running. */
  onBack?: () => void;
  /** Show the language switcher and the avatar (hidden in the runner to keep the header calm). */
  showUser?: boolean;
}

/**
 * Header of the immersive student flow (design «Студент: проверка и экзамен»): the sidebar is
 * hidden, so the flow shows the logo mark, the exam, the language and the student here.
 * `.flow-header h3` carries the exam title (used by the e2e tests); it is the page's level-1
 * heading for assistive technology.
 */
export function StudentHeader({ title, subtitle, actions, onBack, showUser = true }: StudentHeaderProps) {
  const { t } = useTranslation();
  const user = useCurrentUser();
  return (
    <header className="flow-header student-header">
      <div className="student-header-title">
        <span className="brand-mark" aria-hidden="true">
          <Icon name="logo" strokeWidth={2} />
        </span>
        <div className="student-header-text">
          <h3 role="heading" aria-level={1}>
            {title}
          </h3>
          {subtitle && <p>{subtitle}</p>}
        </div>
      </div>
      <div className="student-header-actions">
        {onBack && (
          <button type="button" className="secondary" onClick={onBack}>
            <Icon name="chevronLeft" size={18} />
            {t("exam.backToList")}
          </button>
        )}
        {actions}
        {showUser && <LanguageSwitcher compact />}
        {showUser && user && (
          <span className="avatar student-avatar" title={user.full_name}>
            <span aria-hidden="true">{initials(user.full_name)}</span>
            <span className="sr-only">{user.full_name}</span>
          </span>
        )}
      </div>
    </header>
  );
}
