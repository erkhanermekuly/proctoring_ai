import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatDateTime } from "../../lib/format";
import type { StudentIncident } from "../../lib/types/proctoring";
import { isLocalProfile } from "../../proctoring/sessionPolicy";
import { Alert } from "../Alert";
import { StatusBadge } from "../StatusBadge";
import { eventTypeLabel } from "../monitoring/incidentText";
import { fetchStudentIncidents } from "./appealsApi";
import { StudentAppealForm } from "./StudentAppealForm";
import "../../styles/proctoring.css";

function title(t: Parameters<typeof eventTypeLabel>[0], incident: StudentIncident): string {
  return incident.primary_event_type && incident.primary_event_type !== "PROCTOR_MANUAL"
    ? eventTypeLabel(t, incident.primary_event_type)
    : incident.title;
}

/**
 * Апелляции студента по завершённой сессии: подтверждённые эпизоды, подача апелляции,
 * статус и решение комиссии с обоснованием. Формулировки нейтральные (ТЗ §27).
 */
export function StudentAppeals({ sessionId }: { sessionId: string }) {
  const { t, i18n } = useTranslation();
  const incidents = useAsyncData((signal) => fetchStudentIncidents(sessionId, signal), [sessionId]);
  const items = incidents.data ?? [];
  if (incidents.error !== null) return <Alert tone="error">{describeError(incidents.error, t)}</Alert>;
  if (!incidents.data || items.length === 0) return null;
  const noVideo = isLocalProfile(items[0].processing_profile);
  return (
    <section className="content-card student-appeals" aria-labelledby={`appeals-${sessionId}`}>
      <h3 id={`appeals-${sessionId}`}>{t("appeals.student.title")}</h3>
      <p className="muted">{t("appeals.student.intro")}</p>
      {noVideo && <Alert tone="info">{t("appeals.student.noVideo")}</Alert>}
      <ul className="review-history">
        {items.map((incident) => (
          <li key={incident.id}>
            <b>{title(t, incident)}</b> <StatusBadge kind="plain" value={t(`appeals.student.state.${incident.appeal_status ?? incident.status}`, { defaultValue: incident.status })} />
            <p className="muted small">{formatDateTime(incident.started_at, i18n.language)}</p>
            {incident.decision_rationale && (
              <p>{t("appeals.student.basis", { time: formatDateTime(incident.decided_at, i18n.language), text: incident.decision_rationale })}</p>
            )}
            {incident.appeal_rationale && <p>{t("appeals.student.yourRationale", { text: incident.appeal_rationale })}</p>}
            {incident.resolution_rationale && (
              <Alert tone="info">
                {t("appeals.student.decision", {
                  decision: t(`appeals.status.${incident.appeal_status ?? ""}`, { defaultValue: incident.appeal_status ?? "" }),
                  time: formatDateTime(incident.resolved_at, i18n.language),
                  rationale: incident.resolution_rationale,
                })}
              </Alert>
            )}
            {incident.status === "CONFIRMED" && !incident.appeal_id && (
              <>
                {incident.appeal_until && <p className="muted small">{t(noVideo ? "appeals.student.untilNoVideo" : "appeals.student.until", { time: formatDateTime(incident.appeal_until, i18n.language) })}</p>}
                <StudentAppealForm incidentId={incident.id} onSubmitted={incidents.reload} />
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
