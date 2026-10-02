import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { Icon } from "../../Icon";
import { isProblem, type LiveGroup } from "./liveModel";

interface GroupSectionProps {
  group: LiveGroup;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}

/** Секция учебной группы: заголовок-кнопка (aria-expanded) с числом студентов и сводкой. */
export function GroupSection({ group, expanded, onToggle, children }: GroupSectionProps) {
  const { t } = useTranslation();
  const bodyId = useId();
  const problems = group.rows.filter(isProblem).length;
  const toReview = group.rows.reduce((sum, row) => sum + (row.open_incidents ?? 0), 0);
  const name = group.id === null ? t("live.groups.noGroup") : group.name;
  return (
    <section className={`live-group${expanded ? "" : " collapsed"}`}>
      <h3 className="live-group-heading">
        <button type="button" aria-expanded={expanded} aria-controls={bodyId} onClick={onToggle}>
          <Icon name="chevronDown" size={18} className="live-group-chevron" />
          <Icon name="group" size={18} />
          <span className="live-group-name">{name}</span>
          <span className="live-group-meta">
            {[
              t("live.groups.students", { count: group.rows.length }),
              problems > 0 ? t("live.groups.problems", { count: problems }) : null,
              toReview > 0 ? t("live.groups.toReview", { count: toReview }) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </button>
      </h3>
      <div id={bodyId} hidden={!expanded}>
        {children}
      </div>
    </section>
  );
}
