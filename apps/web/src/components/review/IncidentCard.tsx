import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../lib/errors";
import { formatDateTime } from "../../lib/format";
import type { Evidence, Incident } from "../../lib/types";
import { uuid } from "../../lib/uuid";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { EscalateForm } from "../monitoring/EscalateForm";
import { incidentTitle, otherEvents } from "../monitoring/incidentText";
import { reviewIncident, type Decision, type ReviewDecision } from "./reviewApi";
import {
  awaitsDecision,
  formatOffset,
  isTechnicalIncident,
  severityTone,
  toMillis,
} from "./reviewModel";

const MIN_RATIONALE = 10;
/** Сколько отметок времени показать у каждого из остальных событий инцидента. */
const MAX_TIMES = 5;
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
  /** Профиль без видео: обоснование решения увидит студент. */
  rationaleShown?: boolean;
  onReviewed: () => void;
}

/**
 * Карточка выбранного события: уровень (словом), время от начала, записи и решение человека
 * (подтвердить / ложное срабатывание). «Неясно» и эскалация спрятаны в одно раскрытие «Другие
 * действия». Без цветовых акцентов по серьёзности: уровень назван словом.
 */
export function IncidentCard({ incident, decision, origin, clips, activeClipId, onClipSelect, canControl, reviewAfterExam, rationaleShown = false, onReviewed }: IncidentCardProps) {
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
  const notes = incident.events
    .map((event) => (typeof event.payload?.note === "string" ? event.payload.note.trim() : ""))
    .filter(Boolean);
  const others = otherEvents(t, incident).map((item) => {
    const times = origin === null ? [] : item.startedAt.slice(0, MAX_TIMES).map((value) => formatOffset(Date.parse(value), origin));
    return { ...item, times: times.join(", ") + (times.length > 0 && item.startedAt.length > MAX_TIMES ? "…" : "") };
  });
  const bandWord = tone === "tech" ? t("review.incident.technical") : t(`risk.band.${tone}`);
  // «Другие действия» — одно раскрытие: «неясно» (нужен комментарий) и эскалация.
  const canMarkInconclusive = reviewable && !reviewAfterExam && incident.status !== "INCONCLUSIVE";
  const canEscalate = canControl && !reviewAfterExam && !technical && ESCALATABLE.has(incident.status);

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
    <section className="review-card incident-card" aria-labelledby={titleId}>
      <div className="incident-card-top">
        <span className="incident-kind">{bandWord}</span>
        {start !== null && origin !== null && (
          <span className="muted incident-range">
            {t("review.incident.range", { from: formatOffset(start, origin), to: formatOffset(end ?? start, origin) })}
          </span>
        )}
      </div>
      <h2 id={titleId} className="incident-title">
        {incidentTitle(t, incident)}
      </h2>
      {others.length > 0 && (
        <div className="incident-also">
          <b>{t("review.incident.also")}</b>
          <ul>
            {others.map((item) => (
              <li key={item.type}>
                {item.label}
                {item.times && <span className="muted"> · {item.times}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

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
          {rationaleShown && <small className="muted">{t("review.incident.commentShown")}</small>}
          {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
          <div className="decision-buttons">
            <button type="button" className="btn btn-primary decision" disabled={busy !== null} onClick={() => void submit("CONFIRMED")}>
              {busy === "CONFIRMED" ? t("review.incident.saving") : t("review.incident.confirm")}
            </button>
            <button type="button" className="btn btn-outline-primary decision" disabled={busy !== null} onClick={() => void submit("REJECTED")}>
              {busy === "REJECTED" ? t("review.incident.saving") : t("review.incident.reject")}
            </button>
          </div>
        </form>
      )}
      {saved && (
        <Alert tone="success" live="status">
          {t("review.incident.saved", { decision: t(`review.incident.decisions.${saved}`) })}
        </Alert>
      )}
      {(canMarkInconclusive || canEscalate) && (
        <details className="more-decisions">
          <summary>{t("review.incident.more")}</summary>
          <div className="more-body">
            {canMarkInconclusive && (
              <>
                <button type="button" className="secondary small" disabled={busy !== null} onClick={() => void submit("INCONCLUSIVE")}>
                  {busy === "INCONCLUSIVE" ? t("review.incident.saving") : t("review.incident.inconclusive")}
                </button>
                <small className="muted">{t("review.incident.inconclusiveHint")}</small>
              </>
            )}
            {canEscalate && (
              <div className="escalate-block">
                <p className="more-label">{t("monitoring.control.escalateTitle")}</p>
                <EscalateForm incident={incident} onDone={onReviewed} />
              </div>
            )}
          </div>
        </details>
      )}
    </section>
  );
}
