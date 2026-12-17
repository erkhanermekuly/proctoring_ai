import "../../styles/analytics.css";

import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { request } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import { formatNumber, formatPercent } from "../../lib/format";
import type { ExamStats } from "../../lib/types/exams";
import { Alert } from "../Alert";

function percent(value: number | null, language: string): string {
  return value === null ? "—" : formatPercent(value, language);
}

/** Exam totals and per-question quality: presented, answered, correct rate, mean points. */
export function ExamStatsCard({ examId }: { examId: string }) {
  const { t, i18n } = useTranslation();
  const stats = useAsyncData((signal) => request<ExamStats>(`/reports/exams/${examId}/stats`, { signal }), [examId]);
  if (stats.error !== null) return <Alert tone="error">{describeError(stats.error, t)}</Alert>;
  if (!stats.data) {
    return (
      <p className="muted" role="status">
        {t("common.loading")}
      </p>
    );
  }
  const { totals, questions } = stats.data;
  const metrics = [
    ["assigned", totals.assigned],
    ["finished", totals.finished],
    ["inProgress", totals.in_progress],
    ["pendingManual", totals.pending_manual],
  ] as const;
  return (
    <section className="content-card table-card exam-stats-card">
      <div className="card-heading">
        <h3>{t("reports.stats.title")}</h3>
      </div>
      <dl className="exam-stats-grid">
        {metrics.map(([key, value]) => (
          <div key={key}>
            <dt>{t(`reports.stats.${key}`)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
        <div>
          <dt>{t("reports.stats.average")}</dt>
          <dd>{percent(totals.average_score_fraction, i18n.language)}</dd>
        </div>
        <div>
          <dt>{t("reports.stats.range")}</dt>
          <dd>
            {totals.min_score_fraction === null
              ? "—"
              : `${percent(totals.min_score_fraction, i18n.language)} – ${percent(totals.max_score_fraction, i18n.language)}`}
          </dd>
        </div>
      </dl>
      <div className="table-scroll">
        <table>
          <caption className="table-caption">{t("reports.stats.questions")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("reports.stats.number")}</th>
              <th scope="col">{t("reports.stats.question")}</th>
              <th scope="col">{t("reports.stats.presented")}</th>
              <th scope="col">{t("reports.stats.answered")}</th>
              <th scope="col">{t("reports.stats.correctRate")}</th>
              <th scope="col">{t("reports.stats.averagePoints")}</th>
              <th scope="col">{t("reports.stats.pending")}</th>
            </tr>
          </thead>
          <tbody>
            {questions.map((row) => (
              <tr key={row.question_id}>
                <td className="numeric">{row.number}</td>
                <td>
                  <b className="prompt-preview">{row.prompt}</b>
                  <small>
                    {t(`questions.types.${row.question_type}`, { defaultValue: row.question_type })} ·{" "}
                    {t("reports.stats.maxPoints", { max: formatNumber(row.max_points, i18n.language) })}
                  </small>
                </td>
                <td>{row.presented}</td>
                <td>{row.answered}</td>
                <td>
                  <span className="question-rate">
                    {row.correct_rate !== null && (
                      <span className="question-rate-track" aria-hidden="true">
                        <span style={{ width: `${Math.round(row.correct_rate * 100)}%` }} />
                      </span>
                    )}
                    {percent(row.correct_rate, i18n.language)}
                  </span>
                </td>
                <td>{percent(row.average_points_fraction, i18n.language)}</td>
                <td>{row.pending_manual}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small-text">{t("reports.stats.note")}</p>
    </section>
  );
}
