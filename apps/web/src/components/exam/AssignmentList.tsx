import { useTranslation } from "react-i18next";

import { formatDateTime, formatNumber } from "../../lib/format";
import type { Assignment } from "../../lib/types";
import { EmptyState } from "../EmptyState";
import { Icon } from "../Icon";
import { StatusBadge } from "../StatusBadge";
import { examWindow } from "./examSubtitle";
import "../../styles/student.css";

interface AssignmentListProps {
  assignments: Assignment[];
  busyId: string | null;
  onOpen: (assignment: Assignment) => void;
  onOpenResults?: () => void;
}

function LastResult({ assignment }: { assignment: Assignment }) {
  const { t, i18n } = useTranslation();
  const last = assignment.last_session;
  if (!last) return null;
  const score =
    last.score_earned !== null && last.score_possible !== null
      ? t("delivery.list.resultValue", {
          earned: formatNumber(last.score_earned, i18n.language),
          possible: formatNumber(last.score_possible, i18n.language),
        })
      : assignment.exam.results_visibility === "HIDDEN"
        ? t("delivery.list.resultHidden")
        : last.awaiting_proctor_review
          ? t("delivery.list.resultAwaitingProctor")
          : t("delivery.list.resultPending");
  return (
    <small className="last-result">
      {t("delivery.list.completed", { time: formatDateTime(last.submitted_at, i18n.language) })} · {score}
    </small>
  );
}

export function AssignmentList({ assignments, busyId, onOpen, onOpenResults }: AssignmentListProps) {
  const { t, i18n } = useTranslation();
  if (assignments.length === 0) return <EmptyState title={t("exam.noAssignments")} text={t("exam.noAssignmentsHint")} />;
  return (
    <section className="content-card table-card assignment-card">
      <div className="card-heading">
        <div>
          <h2>{t("exam.assignments")}</h2>
          <p>{t("student.list.subtitle")}</p>
        </div>
        <span className="count">{assignments.length}</span>
      </div>
      <table className="assignment-table">
        <thead>
          <tr>
            <th scope="col">{t("exam.colExam")}</th>
            <th scope="col">{t("exam.colWindow")}</th>
            <th scope="col">{t("exam.colDuration")}</th>
            <th scope="col">{t("exam.colAttempts")}</th>
            <th scope="col">{t("exam.colRequirements")}</th>
            <th scope="col">{t("common.status")}</th>
            <th scope="col">{t("common.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {assignments.map((assignment) => {
            const exam = assignment.exam;
            const requirements = [
              exam.requires_camera && t("exam.reqCamera"),
              exam.requires_microphone && t("exam.reqMicrophone"),
              exam.requires_screen_share && t("exam.reqScreen"),
              exam.requires_identity_check && t("exam.reqIdentity"),
            ].filter(Boolean) as string[];
            const active = assignment.active_session;
            const reason = assignment.start_blocked_reason ?? (assignment.can_start ? null : "WINDOW_CLOSED");
            const extra = assignment.extra_time_minutes ?? 0;
            const finishedAll = !active && reason === "NO_ATTEMPTS_LEFT" && Boolean(assignment.last_session);
            const label = active
              ? t("exam.resume")
              : assignment.can_start
                ? t("exam.start")
                : reason === "NOT_STARTED"
                  ? t("delivery.list.rules")
                  : finishedAll
                    ? t("delivery.list.openResults")
                    : t("exam.unavailable");
            const enabled = Boolean(active) || assignment.can_start || reason === "NOT_STARTED" || (finishedAll && Boolean(onOpenResults));
            return (
              <tr key={assignment.id}>
                <td>
                  <div className="assignment-exam">
                    <span className={`assignment-icon${active ? " active" : ""}`} aria-hidden="true">
                      <Icon name={active ? "review" : "exams"} size={20} />
                    </span>
                    <div>
                      <b>{exam.title}</b>
                      {exam.description && <small>{exam.description}</small>}
                      <LastResult assignment={assignment} />
                    </div>
                  </div>
                </td>
                <td>
                  <time dateTime={exam.starts_at} title={`${formatDateTime(exam.starts_at, i18n.language)} — ${formatDateTime(exam.ends_at, i18n.language)}`}>
                    {examWindow(exam, i18n.language)}
                  </time>
                </td>
                <td>
                  {t("common.minutes", { count: exam.duration_minutes })}
                  {extra > 0 && <small>{t("delivery.list.extraTime", { count: extra })}</small>}
                </td>
                <td>{t("exam.attemptsUsed", { used: assignment.attempts_used, max: exam.max_attempts })}</td>
                <td>{requirements.length ? requirements.join(", ") : t("common.empty")}</td>
                <td>
                  {active ? (
                    <StatusBadge kind="session" value={active.status} />
                  ) : reason ? (
                    <span className="muted">{t(`delivery.list.reason.${reason}`)}</span>
                  ) : (
                    <StatusBadge kind="exam" value={exam.status} />
                  )}
                </td>
                <td>
                  {finishedAll && !onOpenResults ? (
                    <small className="muted">{t("delivery.list.resultsHint")}</small>
                  ) : (
                    <button
                      type="button"
                      className={active || assignment.can_start ? "btn btn-primary" : "secondary"}
                      disabled={!enabled || busyId !== null}
                      aria-label={`${label}: ${exam.title}`}
                      onClick={() => (finishedAll ? onOpenResults?.() : onOpen(assignment))}
                    >
                      {busyId === assignment.id ? t("common.loading") : label}
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
