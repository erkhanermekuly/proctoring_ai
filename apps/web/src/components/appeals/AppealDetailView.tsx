import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatDateTime, formatNumber } from "../../lib/format";
import { isLocalProfile } from "../../proctoring/sessionPolicy";
import { Alert } from "../Alert";
import { StatusBadge } from "../StatusBadge";
import { EvidencePlayer } from "../monitoring/EvidencePlayer";
import { identitySourceText } from "../monitoring/identitySource";
import { eventMetrics, eventTypeLabel, incidentTitle } from "../monitoring/incidentText";
import { AppealDecisionForm } from "./AppealDecisionForm";
import { fetchAppeal } from "./appealsApi";

/** Карточка апелляции для комиссии: инцидент, события, evidence, история решений, решение. */
export function AppealDetailView({ appealId, onResolved }: { appealId: string; onResolved: () => void }) {
  const { t, i18n } = useTranslation();
  const detail = useAsyncData((signal) => fetchAppeal(appealId, signal), [appealId]);
  const data = detail.data;
  if (detail.error !== null) return <Alert tone="error">{describeError(detail.error, t)}</Alert>;
  if (!data) {
    return (
      <p className="muted" role="status">
        {t("common.loading")}
      </p>
    );
  }
  const incident = data.incident;
  return (
    <section className="content-card appeal-detail" aria-labelledby={`appeal-${appealId}`}>
      <div className="card-heading">
        <div>
          <h2 id={`appeal-${appealId}`}>{t("appeals.detailTitle", { name: data.student_name })}</h2>
          <p>
            {data.exam_title} · {t("appeals.attempt", { number: data.session.attempt_number })} ·{" "}
            {formatDateTime(data.session.submitted_at ?? data.session.started_at, i18n.language)}
          </p>
        </div>
        <StatusBadge kind="plain" value={t(`appeals.status.${data.status}`, { defaultValue: data.status })} />
      </div>
      <h3>{t("appeals.studentRationale")}</h3>
      <blockquote className="appeal-quote">{data.rationale}</blockquote>
      <h3>
        {incidentTitle(t, incident)} <StatusBadge kind="severity" value={incident.severity} /> <StatusBadge kind="incident" value={incident.status} />
      </h3>
      <ul className="event-timeline">
        {incident.events.map((event) => (
          <li key={event.id}>
            <b>{eventTypeLabel(t, event.event_type)}</b> <StatusBadge kind="severity" value={event.severity} />{" "}
            <span className="muted">
              {formatDateTime(event.started_at, i18n.language)}
              {eventMetrics(t, event) && ` · ${eventMetrics(t, event)}`}
              {event.model_version && ` · ${t("appeals.model", { version: event.model_version })}`}
            </span>
          </li>
        ))}
      </ul>
      <h3>{t("evidence.title")}</h3>
      {data.evidence.length === 0 ? (
        isLocalProfile(data.processing_profile) ? (
          <Alert tone="info">
            {t("appeals.noVideo", { identity: identitySourceText(t, data.identity_source ?? "UNAVAILABLE", null, i18n.language) })}
          </Alert>
        ) : (
          <p className="muted">{t("appeals.noEvidence")}</p>
        )
      ) : (
        <ul className="evidence-list">
          {data.evidence.map((item) => {
            const label = t("monitoring.evidence.clipLabel", { time: formatDateTime(item.started_at, i18n.language) });
            return (
              <li key={item.id} className="evidence-row">
                <div className="grow">
                  <b>
                    {label} · {t("evidence.duration", { seconds: formatNumber(item.duration_ms / 1000, i18n.language) })}
                  </b>
                  <EvidencePlayer kind="video" label={label} url={item.url} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <h3>{t("appeals.reviews")}</h3>
      <ul className="review-history">
        {data.reviews.map((review) => (
          <li key={review.id}>
            <b>{t(`appeals.reviewDecision.${review.decision}`, { defaultValue: review.decision })}</b> ·{" "}
            <span className="muted">
              {review.reviewer_name ?? review.reviewer_id} · {formatDateTime(review.created_at, i18n.language)}
            </span>
            <p>{review.rationale}</p>
          </li>
        ))}
      </ul>
      {data.status === "OPEN" ? (
        <AppealDecisionForm
          appealId={appealId}
          onResolved={() => {
            detail.reload();
            onResolved();
          }}
        />
      ) : (
        <Alert tone="info">
          {t("appeals.resolvedInfo", {
            decision: t(`appeals.status.${data.status}`, { defaultValue: data.status }),
            time: formatDateTime(data.resolved_at, i18n.language),
            rationale: data.resolution_rationale ?? "",
          })}
        </Alert>
      )}
    </section>
  );
}
