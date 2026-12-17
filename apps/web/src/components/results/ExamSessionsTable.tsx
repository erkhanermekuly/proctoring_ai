import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { request } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import { formatDateTime, formatNumber } from "../../lib/format";
import type { SessionReport } from "../../lib/types";
import { Alert } from "../Alert";
import { EmptyState } from "../EmptyState";
import { StatusBadge } from "../StatusBadge";
import { TrustBadge } from "./TrustBadge";

interface ExamSessionsTableProps {
  examId: string;
  selectedId: string;
  onOpen: (sessionId: string) => void;
}

/** All attempts of an exam with names; opens the session report without copying ids. */
export function ExamSessionsTable({ examId, selectedId, onOpen }: ExamSessionsTableProps) {
  const { t, i18n } = useTranslation();
  const rows = useAsyncData((signal) => request<SessionReport[]>(`/reports/exams/${examId}/sessions`, { signal }), [examId]);
  return (
    <section className="content-card table-card exam-sessions-card">
      <div className="card-heading">
        <h3>{t("reports.sessions.title")}</h3>
        <span className="count">{rows.data?.length ?? 0}</span>
      </div>
      {rows.error !== null && <Alert tone="error">{describeError(rows.error, t)}</Alert>}
      {rows.loading && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {rows.data && rows.data.length === 0 && <EmptyState compact text={t("reports.sessions.none")} />}
      {rows.data && rows.data.length > 0 && (
        <div className="table-scroll">
          <table className="selectable-table">
            <caption className="sr-only">{t("reports.sessions.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("reports.sessions.student")}</th>
                <th scope="col">{t("reports.status")}</th>
                <th scope="col">{t("reports.sessions.submitted")}</th>
                <th scope="col">{t("reports.score")}</th>
                <th scope="col">{t("risk.trust")}</th>
                <th scope="col">{t("reports.incidents")}</th>
                <th scope="col">{t("common.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.data.map((row) => {
                const selected = row.session_id === selectedId;
                const name = row.student_name ?? row.student_id;
                return (
                  <tr key={row.session_id} className={selected ? "selected" : undefined} aria-current={selected ? "true" : undefined}>
                    <td>
                      <b>{name}</b>
                      <small>
                        {row.student_email} · {t("reports.sessions.attempt", { number: row.attempt_number ?? 1 })}
                      </small>
                    </td>
                    <td>
                      <StatusBadge kind="session" value={row.status} />
                    </td>
                    <td>{formatDateTime(row.submitted_at, i18n.language)}</td>
                    <td>
                      {row.score_earned === null || row.score_possible === null
                        ? t("common.empty")
                        : `${formatNumber(row.score_earned, i18n.language)} / ${formatNumber(row.score_possible, i18n.language)}`}
                      {row.grading_status === "PENDING_MANUAL" && <small>{t("grading.PENDING_MANUAL")}</small>}
                    </td>
                    <td>
                      <TrustBadge score={row.risk_score} />
                    </td>
                    <td>{Object.values(row.incident_counts).reduce((sum, value) => sum + value, 0)}</td>
                    <td>
                      <button
                        type="button"
                        className="secondary small"
                        aria-pressed={selected}
                        aria-label={t("reports.sessions.openNamed", { name })}
                        onClick={() => onOpen(row.session_id)}
                      >
                        {t("reports.open")}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
