import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../lib/errors";
import type { ServerClock } from "../../lib/time";
import type { Assignment } from "../../lib/types";
import { Alert } from "../Alert";
import { ExamCountdown } from "./ExamCountdown";
import { ExamRulesDetails } from "./ExamRulesDetails";

interface ExamRulesProps {
  assignment: Assignment;
  clock: ServerClock;
  busy: boolean;
  error: unknown;
  /** Start time reported by 409 EXAM_NOT_STARTED (overrides the assignment's). */
  startsAt: string | null;
  onProceed: () => void;
  onBack: () => void;
  /** The start time was reached: refresh `can_start`. */
  onOpened: () => void;
}

/** Rules before the attempt is created: nothing is recorded yet, the attempt is not used. */
export function ExamRules({ assignment, clock, busy, error, startsAt, onProceed, onBack, onOpened }: ExamRulesProps) {
  const { t } = useTranslation();
  const exam = assignment.exam;
  const opensAt = startsAt ?? exam.starts_at;
  const [notStarted, setNotStarted] = useState(() => clock.remainingTo(opensAt) > 0 && Number.isFinite(clock.remainingTo(opensAt)));
  const reached = useCallback(() => {
    setNotStarted(false);
    onOpened();
  }, [onOpened]);
  const blocked = assignment.start_blocked_reason && assignment.start_blocked_reason !== "NOT_STARTED";

  return (
    <section className="content-card step-card exam-rules" aria-labelledby="exam-rules-title">
      <h3 id="exam-rules-title">{t("delivery.rules.title")}</h3>
      <p>{exam.description ?? t("delivery.rules.intro")}</p>
      <ExamRulesDetails
        exam={exam}
        extraMinutes={assignment.extra_time_minutes ?? 0}
        attempts={{ used: assignment.attempts_used, max: exam.max_attempts }}
      />
      <ul className="consent-points">
        <li>{t("delivery.rules.timerNote")}</li>
        <li>{t("delivery.rules.offlineNote")}</li>
        <li>{t("delivery.rules.singleTabNote")}</li>
      </ul>
      {notStarted && <ExamCountdown startsAt={opensAt} clock={clock} onReached={reached} />}
      {blocked && <Alert tone="info">{t(`delivery.list.reason.${assignment.start_blocked_reason}`)}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="step-actions">
        <button type="button" className="secondary" onClick={onBack}>
          {t("delivery.rules.back")}
        </button>
        <button type="button" className="btn btn-primary" onClick={onProceed} disabled={busy || notStarted || Boolean(blocked)}>
          {busy ? t("common.loading") : t("delivery.rules.proceed")}
        </button>
      </div>
    </section>
  );
}
