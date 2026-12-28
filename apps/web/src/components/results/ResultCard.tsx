import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { formatDateTime, formatNumber } from "../../lib/format";
import type { MyResult } from "../../lib/types/exams";
import { StudentAppeals } from "../appeals/StudentAppeals";
import { StatusBadge } from "../StatusBadge";
import { PostTest } from "./PostTest";
import { ResultReview } from "./ResultReview";

const FINISHED = new Set(["COMPLETED", "TERMINATED"]);
/** Разбор ответов открыт, когда виден балл (предварительный или итоговый). */
const REVIEWABLE = new Set(["PRELIMINARY", "FINAL"]);

/** One attempt of the student: status, score by the exam's visibility rules, appeals. */
export function ResultCard({ result }: { result: MyResult }) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const [reviewOpen, setReviewOpen] = useState(false);
  const reviewable = REVIEWABLE.has(result.visibility_state);
  const score =
    result.score_earned !== null && result.score_possible !== null
      ? t("results.scoreValue", {
          earned: formatNumber(result.score_earned, i18n.language),
          possible: formatNumber(result.score_possible, i18n.language),
        })
      : null;
  return (
    <article className="content-card result-item" aria-labelledby={headingId}>
      <header className="result-header">
        <div>
          <h2 id={headingId}>{result.exam_title}</h2>
          <p className="muted">{t("results.attempt", { number: result.attempt_number })}</p>
        </div>
        <StatusBadge kind="session" value={result.status} />
      </header>
      <dl className="summary-list">
        <dt>{t("results.submittedAt")}</dt>
        <dd>{result.submitted_at ? formatDateTime(result.submitted_at, i18n.language) : t("common.empty")}</dd>
        <dt>{t("results.score")}</dt>
        <dd>
          {score && result.visibility_state !== "HIDDEN" && <span className="result-score">{score}</span>}
          <span className="block muted">{t(`results.state.${result.visibility_state}`)}</span>
          {FINISHED.has(result.status) && result.awaiting_proctor_review && (
            <span className="block muted">{t("results.proctorReview")}</span>
          )}
        </dd>
        {FINISHED.has(result.status) && result.grading_status && (
          <>
            <dt>{t("results.grading")}</dt>
            <dd>{t(`grading.${result.grading_status}`, { defaultValue: t("grading.unknown") })}</dd>
          </>
        )}
      </dl>
      {(import.meta.env.VITE_POST_TEST === "true" || import.meta.env.VITE_DEV_INSTANCE === "true") && result.status === "COMPLETED" && (
        <PostTest sessionId={result.session_id} collapsed />
      )}
      {reviewable && (
        <div className="button-row">
          <button type="button" className="secondary small" aria-expanded={reviewOpen} onClick={() => setReviewOpen((open) => !open)}>
            {reviewOpen ? t("results.review.close") : t("results.review.open")}
          </button>
        </div>
      )}
      {reviewable && reviewOpen && <ResultReview sessionId={result.session_id} />}
      {FINISHED.has(result.status) && <StudentAppeals sessionId={result.session_id} />}
    </article>
  );
}
