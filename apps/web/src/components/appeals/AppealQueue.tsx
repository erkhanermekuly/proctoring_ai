import { useId } from "react";
import { useTranslation } from "react-i18next";

import { formatDateTime } from "../../lib/format";
import type { AppealSummary } from "../../lib/types/proctoring";
import { EmptyState } from "../EmptyState";
import { StatusBadge } from "../StatusBadge";
import { eventTypeLabel } from "../monitoring/incidentText";

interface AppealQueueProps {
  appeals: AppealSummary[];
  total: number;
  selectedId: string | null;
  status: string;
  onStatus: (status: string) => void;
  onSelect: (appealId: string) => void;
}

const STATUSES = ["OPEN", "UPHELD", "OVERTURNED"] as const;
const TONES: Record<string, "warning" | "danger" | "success"> = { OPEN: "warning", UPHELD: "danger", OVERTURNED: "success" };

export function AppealQueue({ appeals, total, selectedId, status, onStatus, onSelect }: AppealQueueProps) {
  const { t, i18n } = useTranslation();
  const statusId = useId();
  return (
    <section className="content-card">
      <div className="card-heading">
        <div>
          <h2>{t("appeals.queue")}</h2>
          <p>{t("appeals.queueHint")}</p>
        </div>
        <span className="count" aria-label={t("appeals.countLabel", { count: total })}>
          {total}
        </span>
      </div>
      <div className="field inline">
        <label htmlFor={statusId}>{t("appeals.filterStatus")}</label>
        <select id={statusId} value={status} onChange={(event) => onStatus(event.target.value)}>
          <option value="">{t("monitoring.filters.all")}</option>
          {STATUSES.map((item) => (
            <option key={item} value={item}>
              {t(`appeals.status.${item}`)}
            </option>
          ))}
        </select>
      </div>
      {appeals.length === 0 ? (
        <EmptyState compact text={t("appeals.empty")} />
      ) : (
        <ul className="incident-list">
          {appeals.map((appeal) => {
            const selected = appeal.id === selectedId;
            const title = appeal.primary_event_type && appeal.primary_event_type !== "PROCTOR_MANUAL" ? eventTypeLabel(t, appeal.primary_event_type) : appeal.incident_title;
            return (
              <li key={appeal.id}>
                <button type="button" className={selected ? "selected" : ""} aria-pressed={selected} onClick={() => onSelect(appeal.id)}>
                  <div className="grow">
                    <b>
                      {selected && <span aria-hidden="true">▶ </span>}
                      {appeal.student_name} · {title}
                    </b>
                    <small>
                      {appeal.exam_title} · {formatDateTime(appeal.created_at, i18n.language)}
                    </small>
                  </div>
                  <StatusBadge kind="severity" value={appeal.incident_severity} />
                  <StatusBadge kind="plain" tone={TONES[appeal.status] ?? "neutral"} value={t(`appeals.status.${appeal.status}`, { defaultValue: appeal.status })} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
