import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { describeCorrect } from "../../lib/exams/answerDisplay";
import { request } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import { formatDateTime, formatNumber } from "../../lib/format";
import { OUTCOME_TONES, reviewOutcome, reviewSummary, type StudentReview } from "../../lib/results/review";
import { Alert } from "../Alert";
import { AnswerView } from "../grading/AnswerView";
import { StatusBadge } from "../StatusBadge";

/**
 * Разбор своей попытки: по каждому вопросу — исход (верно, неверно, частично, ждёт проверки,
 * без ответа), баллы, ответ студента и правильный ответ там, где он есть и ответ не совпал.
 * Пока экзамен идёт у других, сервер отдаёт только вопросы и свои ответы (`answers_visible`).
 * Доступ и состав — по правилам видимости результата, которые задал преподаватель.
 */
export function ResultReview({ sessionId }: { sessionId: string }) {
  const { t, i18n } = useTranslation();
  const review = useAsyncData((signal) => request<StudentReview>(`/me/sessions/${sessionId}/review`, { signal }), [sessionId]);
  if (review.error !== null) return <Alert tone="error">{describeError(review.error, t)}</Alert>;
  if (!review.data) {
    return (
      <p className="muted" role="status">
        {t("common.loading")}
      </p>
    );
  }
  const { items, answers_visible: answersVisible, answers_visible_after: visibleAfter } = review.data;
  const summary = reviewSummary(items);
  return (
    <section className="result-review" aria-label={t("results.review.title")}>
      {answersVisible ? (
        <p className="muted small-text">{t("results.review.summary", summary)}</p>
      ) : (
        <Alert tone="info">
          {visibleAfter
            ? t("results.review.lockedUntil", { time: formatDateTime(visibleAfter, i18n.language) })
            : t("results.review.locked")}
        </Alert>
      )}
      <ol className="result-review-list">
        {items.map((item) => {
          const outcome = reviewOutcome(item);
          const correctLines =
            !answersVisible || outcome === "correct" || outcome === "pending" ? [] : describeCorrect(item, item.correct_answer, t);
          return (
            <li key={item.question_id} className={`result-review-item${answersVisible ? ` is-${outcome}` : ""}`}>
              <div className="result-review-head">
                <b>{t("results.review.question", { number: item.number })}</b>
                {answersVisible && (
                  <>
                    <StatusBadge kind="plain" value={t(`results.review.outcome.${outcome}`)} tone={OUTCOME_TONES[outcome]} />
                    <span className="muted">
                      {t("results.review.points", {
                        earned: formatNumber(item.awarded_points ?? 0, i18n.language),
                        max: formatNumber(item.max_points, i18n.language),
                      })}
                    </span>
                  </>
                )}
              </div>
              <p className="result-review-prompt preserve-lines">{item.prompt}</p>
              <dl className="summary-list">
                <dt>{t("results.review.yourAnswer")}</dt>
                <dd>
                  <AnswerView item={item} />
                </dd>
                {correctLines.length > 0 && (
                  <>
                    <dt>{t("results.review.correctAnswer")}</dt>
                    <dd>
                      {correctLines.length === 1 ? (
                        <p className="answer-text preserve-lines">{correctLines[0]}</p>
                      ) : (
                        <ul className="answer-lines">
                          {correctLines.map((line, index) => (
                            <li key={`${index}-${line}`}>{line}</li>
                          ))}
                        </ul>
                      )}
                    </dd>
                  </>
                )}
              </dl>
            </li>
          );
        })}
      </ol>
      {answersVisible && <p className="muted small-text">{t("results.review.hint")}</p>}
    </section>
  );
}
