import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatDate, formatRelativeSeconds, initials } from "../../lib/format";
import { useNavigation } from "../../lib/navigation";
import { trustBand, trustIndex } from "../../lib/risk";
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
import { severityTone } from "./reviewModel";

const PAGE = 50;
const MAX_LIMIT = 200;
const REFRESH_MS = 20_000;

/** Очередь «Разбор сессий»: попытки с событиями, сгруппированные по сессии, с фильтрами. */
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
      <section className="review-card queue-card" aria-labelledby="review-queue-list">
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
          <ul className="queue-list">
            {items.map((row) => (
              <QueueRow key={row.session_id} row={row} bucket={bucket} now={now} language={i18n.language} onOpen={() => navigate("review", { sessionId: row.session_id })} />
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
  bucket: ReviewBucket;
  now: number;
  language: string;
  onOpen: () => void;
}

function QueueRow({ row, bucket, now, language, onOpen }: QueueRowProps) {
  const { t } = useTranslation();
  const trust = trustIndex(row.risk_score);
  const band = trustBand(trust);
  const tone = severityTone(row.top_severity);
  const groups = row.groups.length ? row.groups.map((group) => group.name).join(", ") : t("review.queue.noGroup");
  return (
    <li>
      <button type="button" className="queue-row" onClick={onOpen}>
        <span className="avatar queue-avatar" aria-hidden="true">
          {initials(row.student_name)}
        </span>
        <span className="queue-who">
          <b>{row.student_name}</b>
          <small>
            {groups} · {t("review.session.attempt", { number: row.attempt_number })}
          </small>
        </span>
        <span className="queue-exam">
          <span>{row.exam_title}</span>
          <small>{formatDate(row.started_at ?? row.exam_starts_at, language)}</small>
        </span>
        <span className="queue-top">
          {row.top_event_type && (
            <span className="queue-top-title">
              <span className={`event-square mark-${tone}`} aria-hidden="true" />
              {t("review.queue.top", { title: eventTypeLabel(t, row.top_event_type) })}
            </span>
          )}
          {row.last_incident_at && <small>{t("review.queue.lastEvent", { time: formatRelativeSeconds(row.last_incident_at, now, language) })}</small>}
        </span>
        <span className="queue-badges">
          {row.counts.pending > 0 ? (
            <span className="badge warning">{t("review.queue.pending", { count: row.counts.pending })}</span>
          ) : (
            <span className="badge success">{t("review.queue.noPending")}</span>
          )}
          {bucket !== "needs_review" && bucket !== "all" && row.matched_incidents !== row.counts.pending && (
            <span className="badge outline">{t("review.queue.matched", { count: row.matched_incidents })}</span>
          )}
          {row.counts.escalated > 0 && <span className="badge suspicion">{t("review.queue.escalated", { count: row.counts.escalated })}</span>}
          {trust === null ? (
            <span className="badge neutral">{t("risk.noData")}</span>
          ) : (
            <span className={`badge risk-${band}`}>
              {t(`risk.band.${band}`)} · {trust}
            </span>
          )}
        </span>
        <span className="queue-open">
          <span className="sr-only">{t("review.queue.open")}</span>
          <Icon name="chevronRight" size={20} />
        </span>
      </button>
    </li>
  );
}
