import { useId } from "react";
import { useTranslation } from "react-i18next";

import { formatNumber, formatPercent } from "../../lib/format";
import { trustBand } from "../../lib/risk";
import { violationBand } from "./metrics";
import type { TopRiskRow } from "./types";

interface TopRisksCardProps {
  rows: TopRiskRow[];
  total: number;
  onOpenExam: (examId: string) => void;
}

/** Exam × group rows ranked by the share of attempts with a confirmed violation. */
export function TopRisksCard({ rows, total, onOpenExam }: TopRisksCardProps) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  return (
    <section className="content-card analytics-card analytics-top" aria-labelledby={headingId}>
      <div className="analytics-card-head">
        <h2 id={headingId}>{t("analytics.top.title")}</h2>
        {total > rows.length && <span className="muted">{t("analytics.top.shown", { shown: rows.length, total })}</span>}
      </div>
      {rows.length === 0 ? (
        <p className="empty">{t("analytics.top.none")}</p>
      ) : (
        <div className="table-scroll">
          <table className="analytics-risk-table">
            <caption className="sr-only">{t("analytics.top.caption")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("reports.exam")}</th>
                <th scope="col">{t("analytics.top.group")}</th>
                <th scope="col" className="numeric">
                  {t("analytics.top.attempts")}
                </th>
                <th scope="col">{t("analytics.top.violations")}</th>
                <th scope="col">{t("risk.trust")}</th>
                <th scope="col">
                  <span className="sr-only">{t("common.actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const band = violationBand(row.violation_rate);
                const trust = row.trust_average === null ? null : Math.round(row.trust_average);
                const trustTone = trust === null ? null : trustBand(trust);
                return (
                  <tr key={`${row.exam_id}:${row.group_id ?? "-"}`}>
                    <th scope="row" className="analytics-exam-cell">
                      {row.exam_title}
                    </th>
                    <td>{row.group_name ?? <span className="muted">{t("analytics.top.noGroup")}</span>}</td>
                    <td className="numeric">{formatNumber(row.attempts, i18n.language)}</td>
                    <td>
                      <span
                        className={`badge risk-${band}`}
                        title={t("analytics.top.rateTitle", { count: row.violation_attempts, attempts: row.attempts })}
                      >
                        {formatPercent(row.violation_rate, i18n.language)}
                      </span>
                      <span className="sr-only">
                        {" "}
                        {t("analytics.top.rateTitle", { count: row.violation_attempts, attempts: row.attempts })}
                      </span>
                    </td>
                    <td>
                      {trust === null || trustTone === null ? (
                        <span className="muted">{t("risk.noData")}</span>
                      ) : (
                        <span className="analytics-trust">
                          <span className="analytics-trust-track" aria-hidden="true">
                            <span className={`risk-dot-${trustTone}`} style={{ width: `${trust}%` }} />
                          </span>
                          <b>{trust}</b>
                          <span className={`risk-text-${trustTone} analytics-trust-word`}>{t(`risk.band.${trustTone}`)}</span>
                        </span>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="text-button small"
                        aria-label={t("analytics.top.openNamed", { exam: row.exam_title })}
                        onClick={() => onOpenExam(row.exam_id)}
                      >
                        {t("analytics.top.open")}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="analytics-footnote">{t("analytics.top.note")}</p>
    </section>
  );
}
