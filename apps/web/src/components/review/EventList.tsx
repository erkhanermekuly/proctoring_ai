import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type { Incident } from "../../lib/types";
import { incidentTitle, otherEvents } from "../monitoring/incidentText";
import { formatOffset, isTechnicalIncident, severityTone, toMillis } from "./reviewModel";

interface EventListProps {
  incidents: Incident[];
  origin: number | null;
  selectedId: string | null;
  onSelect: (incidentId: string) => void;
  /** Фильтры списка (например, «Только ожидающие»). */
  toolbar?: ReactNode;
}

/** «Все события»: инциденты попытки по времени — строгая таблица: время, название, уровень словом. */
export function EventList({ incidents, origin, selectedId, onSelect, toolbar }: EventListProps) {
  const { t } = useTranslation();
  return (
    <section className="review-card event-list-card" aria-labelledby="review-events-title">
      <div className="event-list-head">
        <h2 id="review-events-title">{t("review.events.title", { count: incidents.length })}</h2>
        <div className="event-list-tools">
          <span className="muted">{t("review.events.order")}</span>
          {toolbar}
        </div>
      </div>
      {incidents.length === 0 ? (
        <p className="muted">{t("review.events.empty")}</p>
      ) : (
        <ul className="review-event-list">
          {incidents.map((incident) => {
            const start = toMillis(incident.started_at);
            const time = start !== null && origin !== null ? formatOffset(start, origin) : "—";
            const selected = incident.id === selectedId;
            const title = incidentTitle(t, incident);
            const tone = severityTone(incident.severity);
            const technical = isTechnicalIncident(incident);
            const others = otherEvents(t, incident).map((item) => item.label);
            return (
              <li key={incident.id}>
                <button type="button" className={`event-row${selected ? " selected" : ""}`} aria-pressed={selected} onClick={() => onSelect(incident.id)}>
                  <span className="event-time">{time}</span>
                  <span className="event-title">
                    {title}
                    {others.length > 0 && <small className="event-also">{t("review.events.also", { items: others.join(", ") })}</small>}
                  </span>
                  <span className="event-kind">{technical ? t("review.incident.technical") : t(`risk.band.${tone}`)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
