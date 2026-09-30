import { useTranslation } from "react-i18next";

import { formatDateTime } from "../../lib/format";
import type { Incident } from "../../lib/types";
import { EmptyState } from "../EmptyState";
import { StatusBadge } from "../StatusBadge";
import { incidentTitle } from "./incidentText";

interface IncidentQueueProps {
  incidents: Incident[];
  selectedId: string | null;
  onSelect: (incident: Incident) => void;
  title: string;
  hint?: string;
  total?: number;
}

/** Список инцидентов; доступное имя кнопки — её видимое содержимое (заголовок, бейджи). */
export function IncidentQueue({ incidents, selectedId, onSelect, title, hint, total }: IncidentQueueProps) {
  const { t, i18n } = useTranslation();
  return (
    <section className="content-card">
      <div className="card-heading">
        <div>
          <h3>{title}</h3>
          {hint && <p>{hint}</p>}
        </div>
        <span className="count" aria-label={t("incidents.countLabel", { count: total ?? incidents.length })}>
          {total ?? incidents.length}
        </span>
      </div>
      {incidents.length === 0 ? (
        <EmptyState compact text={t("incidents.none")} />
      ) : (
        <ul className="incident-list">
          {incidents.map((incident) => {
            const selected = selectedId === incident.id;
            return (
              <li key={incident.id}>
                <button type="button" className={selected ? "selected" : ""} aria-pressed={selected} onClick={() => onSelect(incident)}>
                  <div className="grow">
                    <b>
                      {selected && <span aria-hidden="true">▶ </span>}
                      {incidentTitle(t, incident)}
                    </b>
                    <small>
                      {incident.student_name ? `${incident.student_name} · ` : ""}
                      {t("incidents.events", { count: incident.event_count })} · {formatDateTime(incident.started_at, i18n.language)}
                      {incident.exam_title ? ` · ${incident.exam_title}` : ""}
                    </small>
                  </div>
                  <StatusBadge kind="severity" value={incident.severity} />
                  <StatusBadge kind="incident" value={incident.status} />
                  {incident.kind && incident.kind !== "AUTO" && (
                    <StatusBadge kind="plain" tone="neutral" value={t(`monitoring.incidentKind.${incident.kind}`, { defaultValue: incident.kind })} />
                  )}
                  {incident.escalated_to && (
                    <StatusBadge
                      kind="plain"
                      tone="warning"
                      value={t(`monitoring.control.escalatedTo.${incident.escalated_to}`, { defaultValue: incident.escalated_to })}
                    />
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
