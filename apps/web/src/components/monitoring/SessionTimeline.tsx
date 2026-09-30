import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatTime } from "../../lib/format";
import { Alert } from "../Alert";
import { EmptyState } from "../EmptyState";
import { StatusBadge } from "../StatusBadge";
import { EVENT_TYPES } from "./eventTypes";
import { eventMetrics, eventTypeLabel } from "./incidentText";
import { fetchSessionEvents } from "./monitoringApi";

interface SessionTimelineProps {
  sessionId: string;
  /** Меняется при новых событиях (WS) — лента перечитывается. */
  version: number;
}

/** Лента событий сессии по времени с фильтром по типу (ТЗ §8, §9). */
export function SessionTimeline({ sessionId, version }: SessionTimelineProps) {
  const { t, i18n } = useTranslation();
  const [type, setType] = useState("");
  const filterId = useId();
  const events = useAsyncData((signal) => fetchSessionEvents(sessionId, type, signal), [sessionId, type, version]);
  const items = events.data ?? [];
  return (
    <section className="content-card">
      <div className="card-heading">
        <div>
          <h3>{t("monitoring.timeline.title")}</h3>
          <p>{t("monitoring.timeline.hint")}</p>
        </div>
        <div className="field inline">
          <label htmlFor={filterId}>{t("monitoring.filters.eventType")}</label>
          <select id={filterId} value={type} onChange={(event) => setType(event.target.value)}>
            <option value="">{t("monitoring.filters.all")}</option>
            {EVENT_TYPES.map((item) => (
              <option key={item} value={item}>
                {eventTypeLabel(t, item)}
              </option>
            ))}
          </select>
        </div>
      </div>
      {events.error !== null && <Alert tone="error">{describeError(events.error, t)}</Alert>}
      {!events.loading && items.length === 0 && <EmptyState compact text={t("monitoring.timeline.empty")} />}
      {items.length > 0 && (
        <ol className="timeline">
          {items.map((event) => (
            <li key={event.id} data-severity={event.severity}>
              <time dateTime={event.started_at}>{formatTime(event.started_at, i18n.language)}</time>
              <div className="grow">
                <b>{eventTypeLabel(t, event.event_type)}</b> <StatusBadge kind="severity" value={event.severity} />
                <small className="muted">
                  {t(`monitoring.timeline.source.${event.source}`, { defaultValue: event.source })}
                  {eventMetrics(t, event) && ` · ${eventMetrics(t, event)}`}
                  {typeof event.payload?.duration_ms === "number" &&
                    ` · ${t("monitoring.timeline.duration", { seconds: Math.round(event.payload.duration_ms / 100) / 10 })}`}
                  {typeof event.payload?.title === "string" && ` · ${event.payload.title}`}
                </small>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
