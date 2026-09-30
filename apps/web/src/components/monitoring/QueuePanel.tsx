import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { Alert } from "../Alert";
import { EVENT_TYPES, INCIDENT_KINDS, INCIDENT_STATUSES } from "./eventTypes";
import { eventTypeLabel } from "./incidentText";
import { IncidentQueue } from "./IncidentQueue";
import { IncidentReviewForm } from "./IncidentReviewForm";
import { fetchIncidentQueue, type IncidentFilters } from "./monitoringApi";
import { awaitingRecordedReview, type MonitorSession } from "./proctoringMode";
import { usePolling } from "./usePolling";

const PAGE = 50;
const MAX_LIMIT = 200;
const REFRESH_MS = 20_000;

interface QueuePanelProps {
  examId: string;
  canControl: boolean;
  /** Внешний сигнал «инциденты изменились» (WS выбранной сессии, решения). */
  version: number;
  onChanged: () => void;
  /** Участники выбранного экзамена: режим и статус попытки для формы решения. */
  sessions?: readonly MonitorSession[];
}

/**
 * Очередь инцидентов по доступным экзаменам (B16): фильтры по статусу, типу события, виду и
 * эскалации, «показать ещё», автообновление по таймеру; форма решения видна прямо из очереди.
 */
export function QueuePanel({ examId, canControl, version, onChanged, sessions = [] }: QueuePanelProps) {
  const { t } = useTranslation();
  const [filters, setFilters] = useState<Omit<IncidentFilters, "examId">>({ status: "NEEDS_REVIEW", eventType: "", kind: "", escalated: "" });
  const [limit, setLimit] = useState(PAGE);
  const [onlyExam, setOnlyExam] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const ids = { status: useId(), type: useId(), kind: useId(), escalated: useId(), exam: useId() };
  const queue = useAsyncData(
    (signal) => fetchIncidentQueue({ ...filters, examId: onlyExam ? examId : "" }, limit, signal),
    [filters.status, filters.eventType, filters.kind, filters.escalated, onlyExam, examId, limit, version],
  );
  usePolling(queue.reload, REFRESH_MS);

  useEffect(() => setLimit(PAGE), [filters, onlyExam]);

  const items = queue.data?.items ?? [];
  const total = queue.data?.total ?? items.length;
  const current = selected ? items.find((item) => item.id === selected) ?? null : null;
  // Инциденты других экзаменов: режим неизвестен — сервер сам ответит REVIEW_AFTER_EXAM.
  const owner = current ? sessions.find((item) => item.id === current.session_id) : undefined;
  const update = (patch: Partial<typeof filters>) => setFilters((value) => ({ ...value, ...patch }));

  return (
    <section aria-labelledby="queue-heading" className="queue-panel">
      <h2 id="queue-heading">{t("incidents.queue")}</h2>
      <div className="filters">
        <div className="field">
          <label htmlFor={ids.status}>{t("monitoring.filters.status")}</label>
          <select id={ids.status} value={filters.status} onChange={(event) => update({ status: event.target.value })}>
            <option value="">{t("monitoring.filters.all")}</option>
            {INCIDENT_STATUSES.map((item) => (
              <option key={item} value={item}>
                {t(`incidentStatus.${item}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={ids.type}>{t("monitoring.filters.eventType")}</label>
          <select id={ids.type} value={filters.eventType} onChange={(event) => update({ eventType: event.target.value })}>
            <option value="">{t("monitoring.filters.all")}</option>
            {EVENT_TYPES.map((item) => (
              <option key={item} value={item}>
                {eventTypeLabel(t, item)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={ids.kind}>{t("monitoring.filters.kind")}</label>
          <select id={ids.kind} value={filters.kind} onChange={(event) => update({ kind: event.target.value })}>
            <option value="">{t("monitoring.filters.all")}</option>
            {INCIDENT_KINDS.map((item) => (
              <option key={item} value={item}>
                {t(`monitoring.incidentKind.${item}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={ids.escalated}>{t("monitoring.filters.escalated")}</label>
          <select id={ids.escalated} value={filters.escalated} onChange={(event) => update({ escalated: event.target.value as IncidentFilters["escalated"] })}>
            <option value="">{t("monitoring.filters.all")}</option>
            <option value="true">{t("common.yes")}</option>
            <option value="false">{t("common.no")}</option>
          </select>
        </div>
        {examId && (
          <label className="choice compact" htmlFor={ids.exam}>
            <input id={ids.exam} type="checkbox" checked={onlyExam} onChange={(event) => setOnlyExam(event.target.checked)} />
            <span>{t("monitoring.filters.onlyExam")}</span>
          </label>
        )}
      </div>
      {queue.error !== null && <Alert tone="error">{describeError(queue.error, t)}</Alert>}
      <IncidentQueue
        title={t("monitoring.queueResults")}
        hint={t("monitoring.queueHint")}
        incidents={items}
        total={total}
        selectedId={current?.id ?? null}
        onSelect={(item) => setSelected(item.id === selected ? null : item.id)}
      />
      {items.length < total && limit < MAX_LIMIT && (
        <button type="button" className="secondary small" onClick={() => setLimit((value) => Math.min(MAX_LIMIT, value + PAGE))} disabled={queue.loading}>
          {t("monitoring.loadMore", { shown: items.length, total })}
        </button>
      )}
      {current && (
        <IncidentReviewForm
          key={current.id}
          incident={current}
          canControl={canControl}
          reviewAfterExam={owner ? awaitingRecordedReview(owner) : false}
          onReviewed={() => {
            queue.reload();
            onChanged();
          }}
        />
      )}
    </section>
  );
}
