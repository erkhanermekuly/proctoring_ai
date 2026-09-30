import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../lib/errors";
import { formatDateTime } from "../../lib/format";
import type { Evidence, Incident } from "../../lib/types";
import { uuid } from "../../lib/uuid";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { EscalateForm } from "../monitoring/EscalateForm";
import { incidentTitle } from "../monitoring/incidentText";
import { reviewIncident, type Decision, type ReviewDecision } from "./reviewApi";
import {
  awaitsDecision,
  formatOffset,
  incidentConfidence,
  incidentQuality,
  isTechnicalIncident,
  severityTone,
  toMillis,
} from "./reviewModel";

const MIN_RATIONALE = 10;
const ESCALATABLE = new Set(["NEW", "AUTO_GROUPED", "NEEDS_REVIEW", "INCONCLUSIVE"]);

interface IncidentCardProps {
  incident: Incident;
  decision: ReviewDecision | null;
  origin: number | null;
  clips: Evidence[];
  activeClipId: string | null;
  onClipSelect: (clipId: string) => void;
  canControl: boolean;
  /** «Проверка по записи», попытка ещё идёт: решения — после её завершения. */
  reviewAfterExam: boolean;
  onReviewed: () => void;
}

/**
 * Карточка выбранного события: уровень, время от начала, записи, уверенность ИИ, факты из
 * событий и решение человека (подтвердить / ложное срабатывание; «неясно» и эскалация — тише).
 */
export function IncidentCard({ incident, decision, origin, clips, activeClipId, onClipSelect, canControl, reviewAfterExam, onReviewed }: IncidentCardProps) {
  const { t, i18n } = useTranslation();
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState<Decision | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState<Decision | null>(null);
  const [showShort, setShowShort] = useState(false);
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const pending = useRef<{ decision: Decision; key: string } | null>(null);
  const commentId = useId();
  const hintId = useId();
  const titleId = useId();

  const technical = isTechnicalIncident(incident);
  const tone = severityTone(incident.severity);
  const reviewable = awaitsDecision(incident);
  const tooShort = comment.trim().length < MIN_RATIONALE;
  const start = toMillis(incident.started_at);
  const end = toMillis(incident.ended_at) ?? start;
  const confidence = incidentConfidence(incident);
  const quality = incidentQuality(incident);
  const seconds = start !== null && end !== null ? Math.max(0, Math.round((end - start) / 1000)) : 0;
  const source = incident.events[0]?.source ?? null;
  const notes = incident.events
    .map((event) => (typeof event.payload?.note === "string" ? event.payload.note.trim() : ""))
    .filter(Boolean);
  const bandWord = tone === "tech" ? t("review.incident.technical") : t(`risk.band.${tone}`);

  const submit = async (choice: Decision) => {
    if (busy) return;
    if (tooShort) {
      // Решение без обоснования сервер не примет: подсказываем и возвращаем фокус в поле.
      setShowShort(true);
      commentRef.current?.focus();
      return;
    }
    // Повтор после сбоя — с тем же ключом идемпотентности, новое решение — с новым.
    if (!pending.current || pending.current.decision !== choice) pending.current = { decision: choice, key: uuid() };
    setBusy(choice);
    setError(null);
    try {
      await reviewIncident(incident.id, choice, comment, pending.current.key);
      pending.current = null;
      setSaved(choice);
      setComment("");
      onReviewed();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className={`review-card incident-card tone-${tone}`} aria-labelledby={titleId}>
      <div className="incident-card-top">
        <span className={`badge ${tone === "tech" ? "neutral" : `risk-${tone}`}`}>{t("review.incident.selected", { band: bandWord })}</span>
        {start !== null && origin !== null && (
          <span className="muted incident-range">
            {t("review.incident.range", { from: formatOffset(start, origin), to: formatOffset(end ?? start, origin) })}
          </span>
        )}
      </div>
      <h2 id={titleId} className="incident-title">
        {incidentTitle(t, incident)}
      </h2>

      {clips.length > 0 && (
        <ul className="incident-clips" aria-label={t("review.incident.clipsLabel")}>
          {clips.map((clip) => {
            const clipStart = toMillis(clip.started_at);
            const time = clipStart !== null && origin !== null ? formatOffset(clipStart, origin) : formatDateTime(clip.started_at, i18n.language);
            const active = clip.id === activeClipId;
            return (
              <li key={clip.id}>
                <button
                  type="button"
                  className={`clip-tile${active ? " active" : ""}`}
                  aria-pressed={active}
                  onClick={() => onClipSelect(clip.id)}
                  aria-label={t("review.incident.clipShow", { time })}
                >
                  <span className="clip-thumb" aria-hidden="true">
                    <Icon name="camera" size={22} />
                  </span>
                  <span className="clip-time">{time}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {!technical && (
        <div className="confidence">
          <div className="confidence-row">
            <span className="muted">{t("review.incident.confidence")}</span>
            <span className={`risk-text-${tone === "tech" ? "ok" : tone}`}>
              {confidence === null ? t("review.incident.noConfidence") : `${Math.round(confidence * 100)}%`}
            </span>
          </div>
          {confidence !== null && (
            <div
              className={`confidence-bar bar-${tone}`}
              role="meter"
              aria-label={t("review.incident.confidence")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(confidence * 100)}
            >
              <span style={{ width: `${Math.round(confidence * 100)}%` }} />
            </div>
          )}
        </div>
      )}

      <p className="incident-text">
        {t("review.incident.facts", {
          count: incident.event_count,
          seconds,
          source: source ? t(`monitoring.timeline.source.${source}`, { defaultValue: source }) : t("common.unknown"),
        })}{" "}
        {quality !== null && t("review.incident.quality", { value: Math.round(quality * 100) })}
      </p>
      {notes.map((note) => (
        <p key={note} className="incident-text">
          {t("review.incident.note", { note })}
        </p>
      ))}
      {incident.escalated_to && (
        <p className="incident-note">
          {t("review.incident.escalated", {
            to: t(`monitoring.control.escalateTarget.${incident.escalated_to}`, { defaultValue: incident.escalated_to }),
            note: incident.escalation_note ?? "",
          })}
        </p>
      )}

      {decision && (
        <div className="incident-decision">
          <b>{t("review.incident.decision", { decision: t(`review.incident.decisions.${decision.decision}`, { defaultValue: decision.decision }) })}</b>
          <span className="muted">
            {t("review.incident.decisionBy", { name: decision.reviewer_name ?? t("common.unknown"), time: formatDateTime(decision.created_at, i18n.language) })}
          </span>
          <span>{t("review.incident.decisionComment", { text: decision.rationale })}</span>
        </div>
      )}

      {technical && <p className="muted">{t("review.incident.technicalHint")}</p>}
      {!technical && !reviewable && !decision && <p className="muted">{t("review.incident.decided")}</p>}
      {reviewable && reviewAfterExam && (
        <p className="muted" role="note">
          {t("monitoring.mode.reviewAfterExam")}
        </p>
      )}

      {reviewable && !reviewAfterExam && (
        <form className="incident-form" onSubmit={(event) => event.preventDefault()}>
          <label htmlFor={commentId}>{t("review.incident.comment")}</label>
          <textarea
            id={commentId}
            value={comment}
            ref={commentRef}
            onChange={(event) => {
              setComment(event.target.value);
              setShowShort(false);
            }}
            placeholder={t("review.incident.commentPlaceholder")}
            minLength={MIN_RATIONALE}
            maxLength={5000}
            rows={2}
            required
            aria-describedby={hintId}
            aria-invalid={showShort && tooShort}
          />
          <small id={hintId} className={showShort && tooShort ? "form-error" : "muted"}>
            {showShort && tooShort ? t("incidents.rationaleTooShort") : t("review.incident.commentHint")}
          </small>
          {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
          <div className="decision-buttons">
            <button type="button" className="danger decision" disabled={busy !== null} onClick={() => void submit("CONFIRMED")}>
              {busy === "CONFIRMED" ? t("review.incident.saving") : t("review.incident.confirm")}
            </button>
            <button type="button" className="success-button decision" disabled={busy !== null} onClick={() => void submit("REJECTED")}>
              {busy === "REJECTED" ? t("review.incident.saving") : t("review.incident.reject")}
            </button>
          </div>
          {incident.status !== "INCONCLUSIVE" && (
            <details className="more-decisions">
              <summary>{t("review.incident.more")}</summary>
              <div className="more-body">
                <button type="button" className="secondary small" disabled={busy !== null} onClick={() => void submit("INCONCLUSIVE")}>
                  {busy === "INCONCLUSIVE" ? t("review.incident.saving") : t("review.incident.inconclusive")}
                </button>
                <small className="muted">{t("review.incident.inconclusiveHint")}</small>
              </div>
            </details>
          )}
        </form>
      )}
      {saved && (
        <Alert tone="success" live="status">
          {t("review.incident.saved", { decision: t(`review.incident.decisions.${saved}`) })}
        </Alert>
      )}
      {canControl && !reviewAfterExam && !technical && ESCALATABLE.has(incident.status) && (
        <details className="more-decisions">
          <summary>{t("monitoring.control.escalateTitle")}</summary>
          <EscalateForm incident={incident} onDone={onReviewed} />
        </details>
      )}
    </section>
  );
}
