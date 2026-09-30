import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";

import type { ExamSummary } from "../../lib/types";
import { Icon } from "../Icon";
import { MAX_RANGE_DAYS, PRESETS, validRange } from "./period";
import type { AnalyticsFilter, PeriodPreset, Scope } from "./types";

interface AnalyticsFiltersProps {
  filter: AnalyticsFilter;
  onChange: (filter: AnalyticsFilter) => void;
  exams: ExamSummary[];
  groups: { id: string; name: string }[];
  /** Oversight roles see the whole organization; others — the exams they manage. */
  wholeOrganization: boolean;
}

const SCOPES: readonly Scope[] = ["exam", "group", "all"];

/**
 * Scope (exam / group / everything available) and period. In «all» and «exam» scope the exam
 * list is shown (choosing an exam narrows the scope); «group» shows the group list instead.
 */
export function AnalyticsFilters({ filter, onChange, exams, groups, wholeOrganization }: AnalyticsFiltersProps) {
  const { t } = useTranslation();
  const ids = { exam: useId(), group: useId(), period: useId(), from: useId(), to: useId(), rangeHelp: useId() };
  const examSelect = useRef<HTMLSelectElement>(null);
  const groupSelect = useRef<HTMLSelectElement>(null);

  const chooseScope = (scope: Scope) => {
    if (scope === "all") onChange({ ...filter, scope, examId: "", groupId: "" });
    else if (scope === "exam") onChange({ ...filter, scope, groupId: "" });
    else onChange({ ...filter, scope, examId: "" });
    // The list of the chosen scope gets the focus: the next step is choosing from it.
    window.setTimeout(() => (scope === "group" ? groupSelect.current : scope === "exam" ? examSelect.current : null)?.focus(), 0);
  };

  const choosePreset = (preset: PeriodPreset) => onChange({ ...filter, preset });
  const rangeInvalid = filter.preset === "custom" && !validRange(filter.from, filter.to);

  return (
    <div className="analytics-filters" role="search" aria-label={t("analytics.filters.label")}>
      <div className="segmented" role="group" aria-label={t("analytics.filters.scope")}>
        {SCOPES.map((scope) => (
          <button key={scope} type="button" aria-pressed={filter.scope === scope} onClick={() => chooseScope(scope)}>
            {scope === "all" ? t(wholeOrganization ? "analytics.scope.organization" : "analytics.scope.mine") : t(`analytics.scope.${scope}`)}
          </button>
        ))}
      </div>
      {filter.scope === "group" ? (
        <div className="analytics-field">
          <label htmlFor={ids.group}>{t("analytics.filters.group")}</label>
          <select
            id={ids.group}
            ref={groupSelect}
            value={filter.groupId}
            onChange={(event) => onChange({ ...filter, groupId: event.target.value })}
          >
            <option value="">{t("analytics.filters.allGroups")}</option>
            {groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.name}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <div className="analytics-field wide">
          <label htmlFor={ids.exam}>{t("reports.exam")}</label>
          <select
            id={ids.exam}
            ref={examSelect}
            value={filter.examId}
            onChange={(event) =>
              onChange({ ...filter, examId: event.target.value, scope: event.target.value ? "exam" : filter.scope })
            }
          >
            <option value="">{t("analytics.filters.allExams")}</option>
            {exams.map((exam) => (
              <option key={exam.id} value={exam.id}>
                {exam.title} · {t(`examStatus.${exam.status}`, { defaultValue: exam.status })}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="analytics-field">
        <label htmlFor={ids.period}>
          <Icon name="calendar" size={16} /> {t("analytics.filters.period")}
        </label>
        <select id={ids.period} value={filter.preset} onChange={(event) => choosePreset(event.target.value as PeriodPreset)}>
          {PRESETS.map((preset) => (
            <option key={preset} value={preset}>
              {t(`analytics.period.${preset}`)}
            </option>
          ))}
        </select>
      </div>
      {filter.preset === "custom" && (
        <div className="analytics-range">
          <div className="analytics-field">
            <label htmlFor={ids.from}>{t("analytics.filters.from")}</label>
            <input
              id={ids.from}
              type="date"
              value={filter.from}
              max={filter.to || undefined}
              aria-invalid={rangeInvalid || undefined}
              aria-describedby={ids.rangeHelp}
              onChange={(event) => onChange({ ...filter, from: event.target.value })}
            />
          </div>
          <div className="analytics-field">
            <label htmlFor={ids.to}>{t("analytics.filters.to")}</label>
            <input
              id={ids.to}
              type="date"
              value={filter.to}
              min={filter.from || undefined}
              aria-invalid={rangeInvalid || undefined}
              aria-describedby={ids.rangeHelp}
              onChange={(event) => onChange({ ...filter, to: event.target.value })}
            />
          </div>
          <p id={ids.rangeHelp} className={rangeInvalid ? "form-error range-help" : "muted range-help"}>
            {t("analytics.filters.rangeHelp", { days: MAX_RANGE_DAYS })}
          </p>
        </div>
      )}
    </div>
  );
}
