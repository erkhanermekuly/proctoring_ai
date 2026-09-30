import { useTranslation } from "react-i18next";

import type { Incident } from "../../lib/types";
import { incidentTitle } from "../monitoring/incidentText";
import { STATE_BADGE, formatOffset, incidentConfidence, incidentState, severityTone, toMillis } from "./reviewModel";

interface EventListProps {
  incidents: Incident[];
  origin: number | null;
  selectedId: string | null;
  onSelect: (incidentId: string) => void;
}

/** «Все события»: инциденты попытки по времени с уверенностью ИИ и состоянием решения. */
export function EventList({ incidents, origin, selectedId, onSelect }: EventListProps) {
  const { t } = useTranslation();
  return (
    <section className="review-card event-list-card" aria-labelledby="review-events-title">
      <div className="event-list-head">
        <h2 id="review-events-title">{t("review.events.title", { count: incidents.length })}</h2>
        <span className="muted">{t("review.events.order")}</span>
      </div>
      {incidents.length === 0 ? (
        <p className="muted">{t("review.timeline.empty")}</p>
      ) : (
        <ul className="review-event-list">
          {incidents.map((incident) => {
            const start = toMillis(incident.started_at);
            const time = start !== null && origin !== null ? formatOffset(start, origin) : "—";
            const confidence = incidentConfidence(incident);
            const state = incidentState(incident);
            const selected = incident.id === selectedId;
            const title = incidentTitle(t, incident);
            return (
              <li key={incident.id}>
                <button type="button" className={`event-row${selected ? " selected" : ""}`} aria-pressed={selected} onClick={() => onSelect(incident.id)}>
                  <span className={`event-square mark-${severityTone(incident.severity)}`} aria-hidden="true" />
                  <span className="event-time">{time}</span>
                  <span className="event-title">{title}</span>
                  <span className="event-confidence">{confidence === null ? "" : `${Math.round(confidence * 100)}%`}</span>
                  <span className={`badge ${STATE_BADGE[state]} event-status`}>{t(`review.events.status.${state}`)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
