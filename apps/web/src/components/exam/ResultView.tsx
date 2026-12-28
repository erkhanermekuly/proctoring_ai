import { useTranslation } from "react-i18next";

import { formatDateTime, formatNumber } from "../../lib/format";
import { lmsReturnUrl } from "../../lib/lmsLaunch";
import type { SessionDetail } from "../../lib/types";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { PostTest } from "../results/PostTest";
import { StatusBadge } from "../StatusBadge";
import "../../styles/student.css";
import "../../styles/result-score.css";

interface ResultViewProps {
  session: SessionDetail;
  status: string;
  onExit: () => void;
  onOpenResults?: () => void;
}

/**
 * Final state for the student: status, grading progress and the score only when the server
 * returns it (results visibility is enforced by the API) — never the risk score.
 */
export function ResultView({ session, status, onExit, onOpenResults }: ResultViewProps) {
  const { t, i18n } = useTranslation();
  // Пришёл из LMS — кнопка возврата в курс (результат придёт туда сам).
  const returnUrl = lmsReturnUrl();
  const visibility = session.exam.results_visibility;
  const graded = session.grading_status === "GRADED";
  // Эпизоды прокторинга проверяет проктор: это сведение, балл оно не задерживает.
  const awaitingProctor = session.awaiting_proctor_review === true;
  const hasScore = session.score_earned !== null && session.score_possible !== null;
  const scoreText = hasScore
    ? t(graded ? "delivery.result.scoreValue" : "delivery.result.scorePreliminary", {
        earned: formatNumber(session.score_earned ?? 0, i18n.language),
        possible: formatNumber(session.score_possible ?? 0, i18n.language),
      })
    : visibility === "HIDDEN"
      ? t("delivery.result.hidden")
      : t("delivery.result.pending");
  // Процент — крупно сразу под заголовком; баллы «N из M» — рядом
  const percent =
    hasScore && Number(session.score_possible) > 0
      ? Math.round((Number(session.score_earned) / Number(session.score_possible)) * 100)
      : null;
  const gradingKey = session.grading_status ? `delivery.grading.${session.grading_status}` : "delivery.grading.unknown";
  return (
    <section className={`student-card step-card result-card${status === "TERMINATED" ? " terminated" : ""}`}>
      <div className="result-head">
        <span className="result-icon" aria-hidden="true">
          <Icon name={status === "TERMINATED" ? "info" : "check"} size={30} strokeWidth={2.2} />
        </span>
        <div>
          <h3>{t("delivery.result.title")}</h3>
          <p>{status === "TERMINATED" ? t("delivery.result.terminated") : t("delivery.result.thanks")}</p>
        </div>
      </div>
      {(import.meta.env.VITE_POST_TEST === "true" || import.meta.env.VITE_DEV_INSTANCE === "true") && status === "COMPLETED" && (
        <PostTest key={session.id} sessionId={session.id} />
      )}
      {percent !== null && (
        <div className="result-score" role="status">
          <span className="result-score-percent">{formatNumber(percent, i18n.language)}%</span>
          <span className="result-score-points">{scoreText}</span>
        </div>
      )}
      {awaitingProctor && <Alert tone="info">{t("delivery.result.awaitingProctor")}</Alert>}
      <dl className="summary-list result-facts">
        <dt>{t("exam.result.status")}</dt>
        <dd>
          <StatusBadge kind="session" value={status} />
        </dd>
        {session.submitted_at && (
          <>
            <dt>{t("common.time")}</dt>
            <dd>{t("exam.result.submittedAt", { time: formatDateTime(session.submitted_at, i18n.language) })}</dd>
          </>
        )}
        <dt>{t("exam.result.grading")}</dt>
        <dd>{t(gradingKey, { defaultValue: t("delivery.grading.unknown") })}</dd>
        <dt>{t("exam.result.score")}</dt>
        <dd>{scoreText}</dd>
      </dl>
      <div className="student-card-footer">
        <button type="button" className="secondary large" onClick={onExit}>
          {t("exam.backToList")}
        </button>
        {onOpenResults && (
          <button type="button" className="btn btn-primary btn-lg" onClick={onOpenResults}>
            {t("delivery.list.openResults")}
          </button>
        )}
        {returnUrl && (
          <a className="btn btn-primary btn-lg" href={returnUrl}>
            {t("lms.backToCourse")}
          </a>
        )}
      </div>
    </section>
  );
}
