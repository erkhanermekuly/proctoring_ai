import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { intlLocale } from "../../i18n";
import { useCan } from "../../lib/currentUser";
import { describeError } from "../../lib/errors";
import { formatNumber, initials } from "../../lib/format";
import { useNavigation } from "../../lib/navigation";
import { PERMISSIONS } from "../../lib/permissions";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { OPEN_SESSION_STATUSES } from "../monitoring/proctoringMode";
import { usePolling } from "../monitoring/usePolling";
import { EventList } from "./EventList";
import { IncidentCard } from "./IncidentCard";
import { RecordingPlayer } from "./RecordingPlayer";
import { ReviewPlayer } from "./ReviewPlayer";
import { ReviewTimeline } from "./ReviewTimeline";
import { downloadProtocol, fetchSessionReview } from "./reviewApi";
import {
  awaitsDecision,
  buildSummary,
  clipsOf,
  defaultIncident,
  incidentState,
  timelineMarks,
  timelineRange,
  toMillis,
  type IncidentState,
} from "./reviewModel";
import { TrustGauge } from "./TrustGauge";

const OPEN_REFRESH_MS = 20_000;

function clockTime(value: string | null, language: string): string | null {
  const millis = toMillis(value);
  if (millis === null) return null;
  return new Intl.DateTimeFormat(intlLocale(language), { hour: "2-digit", minute: "2-digit" }).format(millis);
}

function dayMonth(value: string | null, language: string): string {
  const millis = toMillis(value);
  if (millis === null) return "";
  return new Intl.DateTimeFormat(intlLocale(language), { day: "numeric", month: "long" }).format(millis);
}

/** Экран разбора одной попытки (макет Review): запись, шкала, индекс доверия, резюме, решения. */
export function SessionReview({ sessionId }: { sessionId: string }) {
  const { t, i18n } = useTranslation();
  const { navigate } = useNavigation();
  const canControl = useCan(PERMISSIONS.proctoringControl);
  const data = useAsyncData((signal) => fetchSessionReview(sessionId, signal), [sessionId]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [clipId, setClipId] = useState<string | null>(null);
  const [onlyPending, setOnlyPending] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<unknown>(null);
  const [now, setNow] = useState(() => Date.now());

  const detail = data.data?.detail ?? null;
  const open = detail ? OPEN_SESSION_STATUSES.has(detail.session_status) : false;
  // Идущая попытка: новые события появляются — данные и «сейчас» обновляются по таймеру.
  usePolling(
    () => {
      setNow(Date.now());
      data.reload();
    },
    OPEN_REFRESH_MS,
    open,
  );

  const incidents = useMemo(
    () => [...(data.data?.incidents ?? [])].sort((left, right) => (toMillis(left.started_at) ?? 0) - (toMillis(right.started_at) ?? 0)),
    [data.data],
  );
  const events = useMemo(() => data.data?.events ?? [], [data.data]);
  const evidence = data.data?.evidence ?? [];
  const recording = useMemo(() => data.data?.recording ?? [], [data.data]);
  const range = useMemo(
    () =>
      detail
        ? timelineRange(
            detail,
            [...events.map((event) => event.started_at), ...events.map((event) => event.ended_at), ...recording.map((item) => item.ended_at)],
            now,
          )
        : null,
    [detail, events, recording, now],
  );
  const origin = range?.origin ?? null;
  const states = useMemo(() => Object.fromEntries(incidents.map((item) => [item.id, incidentState(item)])) as Record<string, IncidentState>, [incidents]);
  const pendingIds = useMemo(() => new Set(incidents.filter(awaitsDecision).map((item) => item.id)), [incidents]);
  const marks = useMemo(() => (range ? timelineMarks(t, events, range) : []), [t, events, range]);
  const shownMarks = onlyPending ? marks.filter((mark) => mark.incidentId !== null && pendingIds.has(mark.incidentId)) : marks;
  const shownIncidents = onlyPending ? incidents.filter((item) => pendingIds.has(item.id)) : incidents;

  const selected = incidents.find((item) => item.id === selectedId) ?? defaultIncident(incidents);
  const clips = selected ? clipsOf(selected, evidence) : [];
  const clip = clips.find((item) => item.id === clipId) ?? clips.find((item) => item.status === "AVAILABLE") ?? clips[0] ?? null;
  const decision = selected ? detail?.decisions.find((item) => item.incident_id === selected.id) ?? null : null;
  const reviewAfterExam = detail ? detail.proctoring_mode === "RECORDED_REVIEW" && open : false;

  const select = (incidentId: string) => {
    setSelectedId(incidentId);
    setClipId(null);
  };

  const exportProtocol = async () => {
    setExporting(true);
    setExportError(null);
    try {
      await downloadProtocol(sessionId);
    } catch (cause) {
      setExportError(cause);
    } finally {
      setExporting(false);
    }
  };

  if (!detail) {
    return (
      <div className="review-page">
        <nav className="breadcrumbs" aria-label={t("review.session.breadcrumbLabel")}>
          <button type="button" onClick={() => navigate("review")}>
            {t("review.session.breadcrumb")}
          </button>
        </nav>
        {data.error !== null ? (
          <Alert tone="error">
            {describeError(data.error, t)}{" "}
            <button type="button" className="link" onClick={data.reload}>
              {t("common.retry")}
            </button>
          </Alert>
        ) : (
          <p className="loading" role="status">
            {t("review.session.loading")}
          </p>
        )}
      </div>
    );
  }

  const counts = detail.counts;
  const start = clockTime(detail.started_at, i18n.language);
  const end = clockTime(detail.submitted_at, i18n.language);
  const info: string[] = [
    detail.groups.length ? detail.groups.map((group) => group.name).join(", ") : t("review.queue.noGroup"),
    t("review.session.attempt", { number: detail.attempt_number }),
  ];
  if (start) info.push(`${start}–${end ?? t("review.session.inProgress")}`);
  else info.push(t("review.session.notStarted"));
  if (detail.score_visible && detail.score_earned !== null && detail.score_possible !== null) {
    info.push(t("review.session.score", { earned: formatNumber(detail.score_earned, i18n.language), possible: formatNumber(detail.score_possible, i18n.language) }));
  }
  const summary = buildSummary(t, incidents, counts, detail, origin, now);
  const selectedStart = selected ? toMillis(selected.started_at) : null;
  const selectedEnd = selected ? toMillis(selected.ended_at) : null;

  return (
    <div className="review-page">
      <header className="review-header">
        <div className="review-heading">
          <nav className="breadcrumbs" aria-label={t("review.session.breadcrumbLabel")}>
            <button type="button" onClick={() => navigate("review")}>
              {t("review.session.breadcrumb")}
            </button>
            <span aria-hidden="true">/</span>
            {detail.exam_title} · {dayMonth(detail.started_at ?? detail.exam_starts_at, i18n.language)}
          </nav>
          <div className="review-title-row">
            <div className="review-avatar" aria-hidden="true">
              {initials(detail.student_name)}
            </div>
            <h1>{detail.student_name}</h1>
            {counts.pending > 0 ? (
              <span className="badge neutral">{t("review.session.statusPending", { count: counts.pending })}</span>
            ) : counts.total > 0 ? (
              <span className="badge neutral">{t("review.session.statusDone")}</span>
            ) : (
              <span className="badge neutral">{t("review.session.statusEmpty")}</span>
            )}
          </div>
          <p className="review-info">{info.join(" · ")}</p>
        </div>
        <div className="review-actions">
          <button type="button" className="secondary" onClick={() => void exportProtocol()} disabled={exporting}>
            <Icon name="download" size={18} />
            {exporting ? t("review.session.protocolBusy") : t("review.session.protocol")}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={counts.pending > 0}
            aria-describedby={counts.pending > 0 ? "review-finish-hint" : undefined}
            onClick={() => navigate("review")}
          >
            {counts.pending > 0 ? t("review.session.finishPending", { count: counts.pending }) : t("review.session.finish")}
          </button>
          {counts.pending > 0 && (
            <span id="review-finish-hint" className="sr-only">
              {t("review.session.finishHint")}
            </span>
          )}
        </div>
      </header>
      {exportError !== null && <Alert tone="error">{describeError(exportError, t)}</Alert>}
      {data.error !== null && <Alert tone="error">{describeError(data.error, t)}</Alert>}

      <div className="review-layout">
        <section className="review-main" aria-label={t("review.player.title")}>
          <div className="review-card player-card">
            {recording.length > 0 && range ? (
              <RecordingPlayer
                sessionId={sessionId}
                segments={recording}
                incidents={shownIncidents}
                range={range}
                selectedIncidentId={selected?.id ?? null}
                onSelectIncident={select}
              />
            ) : (
              <ReviewPlayer sessionId={sessionId} incident={selected} clip={clip} origin={origin} />
            )}
            {range && (
              <ReviewTimeline
                marks={shownMarks}
                range={range}
                selectedIncidentId={selected?.id ?? null}
                selectedWindow={selectedStart !== null ? { from: selectedStart, to: selectedEnd ?? selectedStart } : null}
                states={states}
                onSelect={select}
                toolbar={
                  <>
                    {onlyPending && (
                      <span className="muted">
                        {t("review.player.shown", { shown: shownMarks.length, total: marks.length })}
                      </span>
                    )}
                    <button type="button" className={`filter-chip${onlyPending ? " on" : ""}`} aria-pressed={onlyPending} onClick={() => setOnlyPending((value) => !value)}>
                      {t("review.player.onlyPending")}
                    </button>
                  </>
                }
              />
            )}
          </div>

          <div className="review-summary-row">
            <TrustGauge riskScore={detail.risk_score} />
            <section className="review-card review-summary" aria-labelledby="review-summary-title">
              <h2 id="review-summary-title" className="summary-title">
                <Icon name="sparkle" size={16} strokeWidth={2} />
                {t("review.summary.title")}
              </h2>
              <p className="summary-text">{summary.join(" ")}</p>
              <p className="summary-note">{t("review.summary.note")}</p>
              <div className="summary-counters">
                <span className="counter">{t("review.summary.confirmed", { count: counts.confirmed + counts.appealed })}</span>
                <span className="counter">{t("review.summary.rejected", { count: counts.rejected })}</span>
                <span className="counter">{t("review.summary.pending", { count: counts.pending })}</span>
              </div>
            </section>
          </div>
        </section>

        <aside className="review-side">
          {selected ? (
            <IncidentCard
              key={selected.id}
              incident={selected}
              decision={decision}
              origin={origin}
              clips={clips}
              activeClipId={clip?.id ?? null}
              onClipSelect={setClipId}
              canControl={canControl}
              reviewAfterExam={reviewAfterExam}
              onReviewed={() => {
                setSelectedId(selected.id);
                data.reload();
              }}
            />
          ) : null}
          <EventList incidents={shownIncidents} origin={origin} selectedId={selected?.id ?? null} onSelect={select} />
        </aside>
      </div>

    </div>
  );
}
