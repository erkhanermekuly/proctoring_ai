import { useTranslation } from "react-i18next";

import { formatDateTime, formatNumber } from "../../../lib/format";
import type { StaffExam } from "../../../lib/types/exams";

/** Step «Основное» read-only (published/archived exams or viewers without rights). */
export function ExamOverview({ exam }: { exam: StaffExam }) {
  const { t, i18n } = useTranslation();
  const points = exam.questions.reduce((sum, question) => sum + question.points, 0);
  return (
    <div className="ap-rules-grid">
      <div className="ap-col">
        <section className="ap-card">
          <h2 className="ap-card-title">{t("authoring.exams.overview")}</h2>
          {exam.description && <p className="preserve-lines">{exam.description}</p>}
          <dl className="ap-facts wide">
            <dt>{t("authoring.exams.window")}</dt>
            <dd>
              {formatDateTime(exam.starts_at, i18n.language)} — {formatDateTime(exam.ends_at, i18n.language)}
            </dd>
            <dt>{t("authoring.exams.duration")}</dt>
            <dd>{t("common.minutes", { count: exam.duration_minutes })}</dd>
            <dt>{t("authoring.exams.maxAttempts")}</dt>
            <dd>{exam.max_attempts}</dd>
          </dl>
        </section>
        <section className="ap-card">
          <div className="ap-card-head">
            <h2 className="ap-card-title">{t("authoring.picker.title")}</h2>
            <span className="count">{t("authoring.picker.summary", { count: exam.questions.length, points: formatNumber(points, i18n.language) })}</span>
          </div>
          <ol className="picked-list readonly">
            {exam.questions.map((question) => (
              <li key={question.id}>
                <span className="picked-text">
                  <b>{question.prompt}</b>
                  <small>
                    {t(`questions.types.${question.question_type}`, { defaultValue: String(question.question_type) })} ·{" "}
                    {t("authoring.picker.points", { points: formatNumber(question.points, i18n.language) })}
                  </small>
                </span>
              </li>
            ))}
          </ol>
        </section>
      </div>
      <div className="ap-col">
        <section className="ap-card">
          <h2 className="ap-card-title">{t("adminUi.exam.orderTitle")}</h2>
          <dl className="ap-facts">
            <dt>{t("authoring.exams.questionsPerAttempt")}</dt>
            <dd>{exam.questions_per_attempt ?? t("authoring.exams.allQuestions")}</dd>
            <dt>{t("authoring.exams.randomization")}</dt>
            <dd>
              {[
                exam.randomize_questions ? t("authoring.exams.randomizeQuestions") : null,
                exam.randomize_options ? t("authoring.exams.randomizeOptions") : null,
              ]
                .filter(Boolean)
                .join("; ") || t("common.no")}
            </dd>
          </dl>
        </section>
      </div>
    </div>
  );
}
