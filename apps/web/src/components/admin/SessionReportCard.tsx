import { useEffect, useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { useCan } from "../../lib/currentUser";
import { request } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import { formatNumber, initials } from "../../lib/format";
import { PERMISSIONS } from "../../lib/permissions";
import type { SessionReport } from "../../lib/types";
import { Alert } from "../Alert";
import { useMounted } from "../authoring/useMounted";
import { identitySourceText } from "../monitoring/identitySource";
import { terminationReasonText } from "../monitoring/incidentText";
import { TrustBadge } from "../results/TrustBadge";
import { StatusBadge } from "../StatusBadge";
import { ReopenSessionForm } from "./ReopenSessionForm";

/** Итога проверки нет — «не пройдена». */
function identityKey(status: string | null | undefined): string {
  return status === "CAPTURED" || status === "VERIFIED" || status === "REJECTED" ? status : "NONE";
}

interface SessionReportCardProps {
  /** Session chosen in the exam table; the identifier field stays available. */
  sessionId?: string;
}

/** Summary of one attempt: student, status, score, risk (not a decision), incidents, evidence. */
export function SessionReportCard({ sessionId: chosen }: SessionReportCardProps) {
  const { t, i18n } = useTranslation();
  const inputId = useId();
  const mounted = useMounted();
  const [sessionId, setSessionId] = useState(chosen ?? "");
  const [report, setReport] = useState<SessionReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reopened, setReopened] = useState(false);
  // Возобновление требует exams.manage (сервер: 403 для комиссии и прокторов).
  const canReopen = useCan(PERMISSIONS.examsManage);

  const load = async (id: string) => {
    setBusy(true);
    setError(null);
    setReopened(false);
    try {
      const result = await request<SessionReport>(`/reports/sessions/${encodeURIComponent(id)}`);
      if (mounted.current) setReport(result);
    } catch (cause) {
      if (!mounted.current) return;
      setError(cause);
      setReport(null);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  useEffect(() => {
    if (!chosen) return;
    setSessionId(chosen);
    void load(chosen);
    // `load` only closes over stable setters; reloading on every render is not wanted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosen]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void load(sessionId.trim());
  };

  const incidentTotal = report ? Object.values(report.incident_counts).reduce((sum, value) => sum + value, 0) : 0;
  return (
    <section className="content-card session-report-card">
      <div className="card-heading">
        <h3>{t("reports.sessionReport")}</h3>
      </div>
      <form className="inline-form" onSubmit={submit}>
        <div className="field grow">
          <label htmlFor={inputId}>{t("reports.sessionId")}</label>
          <input id={inputId} value={sessionId} onChange={(event) => setSessionId(event.target.value)} required autoComplete="off" />
        </div>
        <button type="submit" className="btn btn-primary" disabled={busy || !sessionId.trim()}>
          {busy ? t("common.loading") : t("reports.open")}
        </button>
      </form>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {report && (
        <>
          {report.student_name && (
            <p className="report-student">
              <span className="avatar" aria-hidden="true">
                {initials(report.student_name)}
              </span>
              <span>
                <b>{report.student_name}</b>
                {report.student_email && <span className="muted"> · {report.student_email}</span>}
                {report.exam_title && <span className="block muted">{report.exam_title}</span>}
              </span>
            </p>
          )}
          <dl className="summary-list report-summary">
            <dt>{t("reports.status")}</dt>
            <dd>
              <StatusBadge kind="session" value={report.status} />
            </dd>
            <dt>{t("reports.score")}</dt>
            <dd>
              {report.score_earned === null || report.score_possible === null
                ? t("common.empty")
                : `${formatNumber(report.score_earned, i18n.language)} / ${formatNumber(report.score_possible, i18n.language)}`}
            </dd>
            <dt>{t("risk.trust")}</dt>
            <dd>
              <TrustBadge score={report.risk_score} />
            </dd>
            <dt>{t("reports.incidents")}</dt>
            <dd>{incidentTotal}</dd>
            <dt>{t("reports.evidence")}</dt>
            <dd>{report.evidence_count}</dd>
            <dt>{t("reports.identity")}</dt>
            <dd>
              {report.identity_source && report.identity_source !== "UNAVAILABLE"
                ? identitySourceText(t, report.identity_source, report.identity_verified_at, i18n.language)
                : t(`monitoring.identityStatus.${identityKey(report.identity_status)}`)}
            </dd>
            {report.termination_reason && (
              <>
                <dt>{t("reports.termination")}</dt>
                <dd>
                  {terminationReasonText(t, report.termination_reason)}
                  {report.terminated_by_name && <span className="muted"> · {report.terminated_by_name}</span>}
                </dd>
              </>
            )}
          </dl>
          {reopened && <Alert tone="success">{t("reports.reopen.done")}</Alert>}
          {canReopen && (report.status === "COMPLETED" || report.status === "TERMINATED") && (
            <ReopenSessionForm
              sessionId={report.session_id}
              onReopened={() => {
                void load(report.session_id).then(() => {
                  if (mounted.current) setReopened(true);
                });
              }}
            />
          )}
        </>
      )}
    </section>
  );
}
