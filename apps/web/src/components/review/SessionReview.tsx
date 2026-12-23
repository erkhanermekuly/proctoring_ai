import { ProctorAssist } from "../../studies/ProctorAssist";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { useProctorPresence } from "../../hooks/useProctorPresence";
import { intlLocale } from "../../i18n";
import { useCan } from "../../lib/currentUser";
import { describeError } from "../../lib/errors";
import { formatNumber, initials } from "../../lib/format";
import { useNavigation } from "../../lib/navigation";
import { PERMISSIONS } from "../../lib/permissions";
import { isLocalProfile } from "../../proctoring/sessionPolicy";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { identityLines } from "../monitoring/identitySource";
import { OPEN_SESSION_STATUSES } from "../monitoring/proctoringMode";
import { usePolling } from "../monitoring/usePolling";
import { EventList } from "./EventList";
import { IncidentCard } from "./IncidentCard";
import { LiveBroadcast } from "../monitoring/live/LiveBroadcast";
import "../../styles/live.css";
import { RecordingPlayer } from "./RecordingPlayer";
import { ReviewPlayer } from "./ReviewPlayer";
import { downloadProtocol, fetchSessionReview } from "./reviewApi";
import {
  awaitsDecision,
  clipsOf,
  defaultIncident,
  timelineRange,
  toMillis,
} from "./reviewModel";

// Идущая попытка: события, инциденты и клипы подтягиваются каждые 5 с.
const OPEN_REFRESH_MS = 5_000;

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

const LIVE_STATUSES = new Set(["IN_PROGRESS", "TEMP_OFFLINE"]);

/** Экран разбора одной попытки (макет Review): запись, список событий под ней, решения. */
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
  const [playerMode, setPlayerMode] = useState<"live" | "record">("live");

  const detail = data.data?.detail ?? null;
  const open = detail ? OPEN_SESSION_STATUSES.has(detail.session_status) : false;
  // Прямой эфир: попытка идёт, у проверяющего есть право управлять ею, режим — не «Проверка по
  // записи», а профиль допускает видео (в LOCAL_ONLY и HYBRID_IDENTITY его на сервере нет).
  const liveAvailable = Boolean(detail && canControl && LIVE_STATUSES.has(detail.session_status) && detail.proctoring_mode !== "RECORDED_REVIEW" && !isLocalProfile(detail.processing_profile));
  const showLive = liveAvailable && playerMode === "live";
  // Студент видит, что проверяющий открыл его попытку (heartbeat, пока экран открыт).
  useProctorPresence(sessionId, open);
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
  const pendingIds = useMemo(() => new Set(incidents.filter(awaitsDecision).map((item) => item.id)), [incidents]);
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
          {identityLines(t, detail.identity, i18n.language).map((line) => (
            <p key={line} className="review-info">
              {line}
            </p>
          ))}
        </div>
        <div className="review-actions">
          <button type="button" className="secondary" onClick={() => void exportProtocol()} disabled={exporting}>
            <Icon name="download" size={18} />
            {exporting ? t("review.session.protocolBusy") : t("review.session.protocol")}
          </button>
        </div>
      </header>
      {detail.score_awaits_review && <Alert tone="info">{t("review.session.scoreAwaits")}</Alert>}
      {exportError !== null && <Alert tone="error">{describeError(exportError, t)}</Alert>}
      {data.error !== null && <Alert tone="error">{describeError(data.error, t)}</Alert>}

      {(import.meta.env.VITE_DEV_INSTANCE === "true" || import.meta.env.VITE_STUDY_RELEASE === "true") && <ProctorAssist key={sessionId} sessionId={sessionId} />}
      <div className="review-layout">
        <section className="review-main" aria-label={t("review.player.title")}>
          <div className="review-card player-card">
            {liveAvailable && (
              <div className="segmented player-mode" role="group" aria-label={t("live.review.modeLabel")}>
                <button type="button" aria-pressed={playerMode === "live"} onClick={() => setPlayerMode("live")}>
                  <span className="wall-live-dot" aria-hidden="true" />
                  {t("live.review.live")}
                </button>
                <button type="button" aria-pressed={playerMode === "record"} onClick={() => setPlayerMode("record")}>
                  <Icon name="replay" size={16} />
                  {t("live.review.record")}
                </button>
              </div>
            )}
            {showLive ? (
              <LiveBroadcast sessionId={sessionId} studentName={detail.student_name} />
            ) : recording.length > 0 && range ? (
              <RecordingPlayer
                sessionId={sessionId}
                segments={recording}
                incidents={shownIncidents}
                range={range}
                selectedIncidentId={selected?.id ?? null}
                onSelectIncident={select}
              />
            ) : (
              <ReviewPlayer sessionId={sessionId} incident={selected} clip={clip} origin={origin} noMedia={isLocalProfile(detail.processing_profile)} />
            )}
          </div>
          <EventList
            incidents={shownIncidents}
            origin={origin}
            selectedId={selected?.id ?? null}
            onSelect={select}
            toolbar={
              <>
                {onlyPending && (
                  <span className="muted">
                    {t("review.player.shown", { shown: shownIncidents.length, total: incidents.length })}
                  </span>
                )}
                <button type="button" className={`filter-chip${onlyPending ? " on" : ""}`} aria-pressed={onlyPending} onClick={() => setOnlyPending((value) => !value)}>
                  {t("review.player.onlyPending")}
                </button>
              </>
            }
          />
        </section>

        <aside className="review-side">
          {selected ? (
            <IncidentCard
              rationaleShown={isLocalProfile(detail.processing_profile)}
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
        </aside>
      </div>

    </div>
  );
}
