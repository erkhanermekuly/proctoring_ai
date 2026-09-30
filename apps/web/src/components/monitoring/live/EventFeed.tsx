import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../../hooks/useAsyncData";
import { describeError } from "../../../lib/errors";
import { parseServerDate } from "../../../lib/time";
import { Alert } from "../../Alert";
import { Icon } from "../../Icon";
import { incidentTitle, percent } from "../incidentText";
import { fetchIncidentQueue } from "../monitoringApi";
import { usePolling } from "../usePolling";
import { FEED_SEVERITIES, eventIcon, incidentConfidence, severityBand, type FeedFilter } from "./liveModel";

export const FEED_LIMIT = 50;
export const FEED_REFRESH_MS = 15_000;

interface EventFeedProps {
  examId: string;
  /** Меняется, когда инциденты изменились на этой странице — лента перечитывается. */
  version: number;
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  timeFormat: Intl.DateTimeFormat;
}

/**
 * «Лента ИИ-событий»: последние инциденты выбранного экзамена (GET /incidents?exam_id=…),
 * фильтр по серьёзности. Щелчок по строке выбирает плитку студента. Решения по инцидентам —
 * в панели сессии и на странице «Разбор сессий».
 */
export function EventFeed({ examId, version, selectedSessionId, onSelectSession, timeFormat }: EventFeedProps) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState<FeedFilter>("all");
  const feed = useAsyncData(
    (signal) => fetchIncidentQueue({ status: "", eventType: "", kind: "", escalated: "", examId }, FEED_LIMIT, signal),
    [examId, version],
    examId !== "",
  );
  usePolling(feed.reload, FEED_REFRESH_MS, examId !== "");

  const items = useMemo(
    () => [...(feed.data?.items ?? [])].sort((left, right) => parseServerDate(right.started_at) - parseServerDate(left.started_at)),
    [feed.data],
  );
  const counts = useMemo(() => {
    const result: Record<FeedFilter, number> = { all: items.length, high: 0, medium: 0, low: 0 };
    for (const item of items) if (item.severity in result) result[item.severity as FeedFilter] += 1;
    return result;
  }, [items]);
  const visible = filter === "all" ? items : items.filter((item) => item.severity === filter);
  const total = feed.data?.total ?? 0;

  return (
    <section className="live-feed" aria-labelledby="live-feed-title">
      <div className="live-feed-head">
        <h2 id="live-feed-title">
          <Icon name="sparkle" size={18} className="live-feed-mark" />
          {t("live.feed.title")}
        </h2>
        {feed.data && <span className="muted small-text">{t("live.feed.total", { count: total })}</span>}
      </div>
      <div className="live-feed-filters" role="group" aria-label={t("live.feed.filterLabel")}>
        <button type="button" className="feed-chip all" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
          {t("live.feed.all", { count: counts.all })}
        </button>
        {FEED_SEVERITIES.map((severity) => (
          <button
            key={severity}
            type="button"
            className={`feed-chip risk-${severityBand(severity)}`}
            aria-pressed={filter === severity}
            onClick={() => setFilter(filter === severity ? "all" : severity)}
          >
            {t(`live.feed.${severity}`, { count: counts[severity] })}
          </button>
        ))}
      </div>
      {feed.error !== null && <Alert tone="error">{describeError(feed.error, t)}</Alert>}
      {feed.loading && !feed.data && (
        <div className="live-feed-list" aria-busy="true">
          {[0, 1, 2, 3].map((index) => (
            <div key={index} className="skeleton live-feed-skeleton" />
          ))}
        </div>
      )}
      {feed.data && items.length === 0 && (
        <div className="live-feed-empty">
          <span aria-hidden="true">
            <Icon name="shieldCheck" size={36} strokeWidth={1.6} />
          </span>
          <b>{t("live.feed.emptyTitle")}</b>
          <p>{t("live.feed.emptyText")}</p>
        </div>
      )}
      {feed.data && items.length > 0 && visible.length === 0 && <p className="empty">{t("live.feed.emptyFiltered")}</p>}
      {visible.length > 0 && (
        <ul className="live-feed-list">
          {visible.map((incident) => {
            const band = severityBand(incident.severity);
            const confidence = percent(incidentConfidence(incident));
            const hot = incident.severity === "high" && incident.status === "NEEDS_REVIEW";
            const selected = incident.session_id === selectedSessionId;
            return (
              <li key={incident.id}>
                <button
                  type="button"
                  className={`live-feed-row${hot ? " hot" : ""}${selected ? " selected" : ""}`}
                  aria-pressed={selected}
                  onClick={() => onSelectSession(incident.session_id)}
                >
                  <span className={`live-feed-icon risk-${band}`} aria-hidden="true">
                    <Icon name={eventIcon(incident.primary_event_type)} size={19} strokeWidth={1.9} />
                  </span>
                  <span className="live-feed-text">
                    <span className="live-feed-line">
                      <b>{incidentTitle(t, incident)}</b>
                      <time dateTime={incident.started_at}>{timeFormat.format(parseServerDate(incident.started_at))}</time>
                    </span>
                    <span className="live-feed-student">
                      {incident.student_name ?? t("common.unknown")} · <span className={`risk-text-${band}`}>{t(`severity.${incident.severity}`, { defaultValue: incident.severity })}</span>
                      {" · "}
                      {t(`incidentStatus.${incident.status}`, { defaultValue: incident.status })}
                    </span>
                    {confidence !== null && (
                      <span className="live-feed-confidence">
                        <span className="live-feed-track" aria-hidden="true">
                          <span className={`risk-dot-${band}`} style={{ width: `${confidence}%` }} />
                        </span>
                        <span className={`risk-text-${band}`}>
                          <span aria-hidden="true">{confidence}%</span>
                          <span className="sr-only">{t("live.feed.confidence", { value: confidence })}</span>
                        </span>
                      </span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {total > items.length && <p className="muted small-text">{t("live.feed.shown", { shown: items.length, total })}</p>}
      <p className="muted small-text live-feed-refresh">{t("live.feed.refresh", { seconds: FEED_REFRESH_MS / 1000 })}</p>
    </section>
  );
}
