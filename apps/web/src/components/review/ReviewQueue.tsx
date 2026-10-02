import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatDate, formatRelativeSeconds, initials } from "../../lib/format";
import { useNavigation } from "../../lib/navigation";
import type { ExamSummary } from "../../lib/types";
import { requestSignal } from "../../proctoring/net";
import { Alert } from "../Alert";
import { EmptyState } from "../EmptyState";
import { Icon } from "../Icon";
import { PageHeader } from "../PageHeader";
import { EVENT_TYPES } from "../monitoring/eventTypes";
import { eventTypeLabel } from "../monitoring/incidentText";
import { usePolling } from "../monitoring/usePolling";
import { REVIEW_BUCKETS, fetchReviewQueue, type ReviewBucket, type ReviewSessionRow } from "./reviewApi";

const PAGE = 50;
const MAX_LIMIT = 200;
const REFRESH_MS = 20_000;

/**
 * Очередь «Разбор сессий»: попытки с событиями, сгруппированные по сессии, с фильтрами. Каждая
 * попытка — карточка Bootstrap (.card) в сетке .row / .col-sm-6 (styles/bootstrap.scss).
 */
export function ReviewQueue() {
  const { t, i18n } = useTranslation();
  const { navigate } = useNavigation();
  const [bucket, setBucket] = useState<ReviewBucket>("needs_review");
  const [examId, setExamId] = useState("");
  const [eventType, setEventType] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const ids = { exam: useId(), type: useId() };
  const exams = useAsyncData((signal) => api<ExamSummary[]>("/exams", { signal: requestSignal(undefined, signal) }), []);
  const queue = useAsyncData((signal) => fetchReviewQueue({ bucket, examId, eventType }, limit, signal), [bucket, examId, eventType, limit]);
  usePolling(queue.reload, REFRESH_MS);
  useEffect(() => setLimit(PAGE), [bucket, examId, eventType]);

  const items = queue.data?.items ?? [];
  const total = queue.data?.total ?? items.length;
  const now = Date.now();

  return (
    <div className="review-page">
      <PageHeader
        eyebrow={t("review.queue.eyebrow")}
        title={t("review.queue.title")}
        intro={t("review.queue.intro")}
        aside={queue.data ? <span className="count">{t("review.queue.count", { count: total })}</span> : undefined}
      />
      <div className="review-filters">
        <div className="segmented" role="group" aria-label={t("review.queue.bucketsLabel")}>
          {REVIEW_BUCKETS.map((item) => (
            <button key={item} type="button" aria-pressed={bucket === item} onClick={() => setBucket(item)}>
              {t(`review.queue.bucket.${item}`)}
            </button>
          ))}
        </div>
        <div className="field">
          <label htmlFor={ids.exam}>{t("review.queue.exam")}</label>
          <select id={ids.exam} value={examId} onChange={(event) => setExamId(event.target.value)}>
            <option value="">{t("review.queue.allExams")}</option>
            {(exams.data ?? []).map((exam) => (
              <option key={exam.id} value={exam.id}>
                {exam.title}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={ids.type}>{t("review.queue.eventType")}</label>
          <select id={ids.type} value={eventType} onChange={(event) => setEventType(event.target.value)}>
            <option value="">{t("review.queue.allTypes")}</option>
            {EVENT_TYPES.map((item) => (
              <option key={item} value={item}>
                {eventTypeLabel(t, item)}
              </option>
            ))}
          </select>
        </div>
      </div>
      {queue.error !== null && <Alert tone="error">{describeError(queue.error, t)}</Alert>}
      {exams.error !== null && <Alert tone="error">{describeError(exams.error, t)}</Alert>}
      <section className="queue-section" aria-labelledby="review-queue-list">
        <h2 id="review-queue-list" className="sr-only">
          {t("review.queue.listLabel")}
        </h2>
        {queue.loading && !queue.data ? (
          <p className="loading" role="status">
            {t("common.loading")}
          </p>
        ) : items.length === 0 ? (
          <EmptyState compact text={bucket === "needs_review" && !examId && !eventType ? t("review.queue.emptyPending") : t("review.queue.empty")} />
        ) : (
          <ul className="row g-3 queue-grid">
            {items.map((row) => (
              <QueueRow key={row.session_id} row={row} now={now} language={i18n.language} onOpen={() => navigate("review", { sessionId: row.session_id })} />
            ))}
          </ul>
        )}
        {items.length < total && limit < MAX_LIMIT && (
          <button type="button" className="secondary small" onClick={() => setLimit((value) => Math.min(MAX_LIMIT, value + PAGE))} disabled={queue.loading}>
            {t("review.queue.loadMore", { shown: items.length, total })}
          </button>
        )}
        <p className="muted queue-refresh">{t("review.queue.autoRefresh")}</p>
      </section>
    </div>
  );
}

interface QueueRowProps {
  row: ReviewSessionRow;
  now: number;
  language: string;
  onOpen: () => void;
}

function QueueRow({ row, now, language, onOpen }: QueueRowProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const groups = row.groups.length ? row.groups.map((group) => group.name).join(", ") : t("review.queue.noGroup");
  return (
    <li className="col-sm-6">
      <article className="card queue-item" aria-labelledby={titleId}>
        <div className="card-body">
          <div className="queue-item-head">
            <span className="avatar queue-avatar" aria-hidden="true">
              {initials(row.student_name)}
            </span>
            <div className="queue-who">
              <h5 className="card-title" id={titleId}>
                {row.student_name}
              </h5>
              <small>
                {groups} · {t("review.session.attempt", { number: row.attempt_number })}
              </small>
            </div>
          </div>
          <p className="card-text queue-exam">
            <span>{row.exam_title}</span>
            <small>{formatDate(row.started_at ?? row.exam_starts_at, language)}</small>
          </p>
          {(row.top_event_type || row.last_incident_at) && (
            <p className="card-text queue-top">
              {row.top_event_type && (
                <span className="queue-top-title">{t("review.queue.top", { title: eventTypeLabel(t, row.top_event_type) })}</span>
              )}
              {row.last_incident_at && <small>{t("review.queue.lastEvent", { time: formatRelativeSeconds(row.last_incident_at, now, language) })}</small>}
            </p>
          )}
          <button type="button" className="btn btn-primary" onClick={onOpen} aria-describedby={titleId}>
            {t("review.queue.open")}
            <Icon name="chevronRight" size={18} />
          </button>
        </div>
      </article>
    </li>
  );
}
