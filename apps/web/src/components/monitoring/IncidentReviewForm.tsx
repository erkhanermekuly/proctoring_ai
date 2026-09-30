import { useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { describeError } from "../../lib/errors";
import { formatDateTime } from "../../lib/format";
import type { Incident } from "../../lib/types";
import { uuid } from "../../lib/uuid";
import { requestSignal } from "../../proctoring/net";
import { Alert } from "../Alert";
import { StatusBadge } from "../StatusBadge";
import { EscalateForm } from "./EscalateForm";
import { eventMetrics, eventTypeLabel, incidentTitle } from "./incidentText";

type Decision = "CONFIRMED" | "REJECTED" | "INCONCLUSIVE";
const DECISIONS: Decision[] = ["CONFIRMED", "REJECTED", "INCONCLUSIVE"];
const MIN_RATIONALE = 10;
const REVIEWABLE = new Set(["NEEDS_REVIEW", "INCONCLUSIVE"]);
const ESCALATABLE = new Set(["NEW", "AUTO_GROUPED", "NEEDS_REVIEW", "INCONCLUSIVE"]);

interface IncidentReviewFormProps {
  incident: Incident;
  canControl?: boolean;
  /**
   * Попытка в режиме «Проверка по записи» ещё идёт: решение и эскалация — после её завершения
   * (сервер ответил бы 409 REVIEW_AFTER_EXAM / LIVE_PROCTORING_DISABLED).
   */
  reviewAfterExam?: boolean;
  onReviewed: () => void;
}

/** Human review: decision + rationale (≥ 10 chars) with an idempotency key per submission. */
export function IncidentReviewForm({ incident, canControl = false, reviewAfterExam = false, onReviewed }: IncidentReviewFormProps) {
  const { t, i18n } = useTranslation();
  const [decision, setDecision] = useState<Decision>("INCONCLUSIVE");
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState<Decision | null>(null);
  const idempotencyKey = useRef<string | null>(null);
  const rationaleId = useId();
  const hintId = useId();
  const technical = incident.kind === "TECHNICAL";
  // A-6: INCONCLUSIVE можно пересмотреть; технические инциденты не подтверждаются как нарушение.
  const reviewable = incident.reviewable ?? (!technical && REVIEWABLE.has(incident.status));
  const tooShort = rationale.trim().length < MIN_RATIONALE;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (tooShort) return;
    idempotencyKey.current ??= uuid();
    setBusy(true);
    setError(null);
    try {
      await api(`/incidents/${incident.id}/review`, {
        method: "POST",
        body: JSON.stringify({ decision, rationale: rationale.trim(), idempotency_key: idempotencyKey.current }),
        signal: requestSignal(),
      });
      setSaved(decision);
      setRationale("");
      idempotencyKey.current = null;
      onReviewed();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="content-card review-card" aria-labelledby={`review-${incident.id}`}>
      <div className="card-heading">
        <div>
          <h3 id={`review-${incident.id}`}>{incidentTitle(t, incident)}</h3>
          <p>{technical ? t("monitoring.technicalHint") : t("incidents.reviewHint")}</p>
        </div>
        <StatusBadge kind="incident" value={incident.status} />
      </div>
      <p>
        <StatusBadge kind="severity" value={incident.severity} />{" "}
        {incident.student_name && <span className="muted">{incident.student_name} · </span>}
        <span className="muted">{formatDateTime(incident.started_at, i18n.language)}</span>
      </p>
      {incident.escalated_to && (
        <Alert tone="warning">
          {t("monitoring.control.escalatedInfo", {
            to: t(`monitoring.control.escalateTarget.${incident.escalated_to}`, { defaultValue: incident.escalated_to }),
            note: incident.escalation_note ?? "",
          })}
        </Alert>
      )}
      <h4>{t("incidents.timeline")}</h4>
      <ul className="event-timeline">
        {incident.events.map((event) => (
          <li key={event.id}>
            <b>{eventTypeLabel(t, event.event_type)}</b> <StatusBadge kind="severity" value={event.severity} />{" "}
            <span className="muted">
              {formatDateTime(event.started_at, i18n.language)}
              {eventMetrics(t, event) && ` · ${eventMetrics(t, event)}`}
              {typeof event.payload?.note === "string" && event.payload.note && ` · ${event.payload.note}`}
            </span>
          </li>
        ))}
      </ul>
      <p className="principle-inline">{t("monitoring.principle")}</p>
      {reviewable && reviewAfterExam && (
        <p className="muted" role="note">
          {t("monitoring.mode.reviewAfterExam")}
        </p>
      )}
      {reviewable && !reviewAfterExam && (
        <form onSubmit={(event) => void submit(event)} className="review-form">
          <fieldset>
            <legend>{t("incidents.decision")}</legend>
            {DECISIONS.map((option) => (
              <label key={option} className="choice">
                <input type="radio" name={`decision-${incident.id}`} value={option} checked={decision === option} onChange={() => setDecision(option)} />
                <span>{t(`incidents.${option}`)}</span>
              </label>
            ))}
          </fieldset>
          <div className="field">
            <label htmlFor={rationaleId}>{t("incidents.rationale")}</label>
            <textarea
              id={rationaleId}
              value={rationale}
              onChange={(event) => setRationale(event.target.value)}
              minLength={MIN_RATIONALE}
              maxLength={5000}
              rows={4}
              required
              aria-describedby={hintId}
              aria-invalid={rationale.length > 0 && tooShort}
            />
            <small id={hintId}>{t("incidents.rationaleHint")}</small>
          </div>
          {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
          <button type="submit" className="primary" disabled={busy || tooShort}>
            {busy ? t("incidents.submitting") : t("incidents.submit")}
          </button>
        </form>
      )}
      {saved && <Alert tone="success">{t("incidents.saved", { decision: t(`incidents.${saved}`) })}</Alert>}
      {canControl && !reviewAfterExam && !technical && ESCALATABLE.has(incident.status) && <EscalateForm incident={incident} onDone={onReviewed} />}
    </section>
  );
}
