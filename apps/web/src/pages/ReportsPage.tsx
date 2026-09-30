import "../styles/authoring.css";
import "../styles/grading.css";
import "../styles/analytics.css";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert } from "../components/Alert";
import { ExamExport } from "../components/admin/ExamExport";
import { SessionReportCard } from "../components/admin/SessionReportCard";
import { AnalyticsFilters } from "../components/analytics/AnalyticsFilters";
import { DecisionsCard } from "../components/analytics/DecisionsCard";
import { FlagTypesCard } from "../components/analytics/FlagTypesCard";
import { KpiTiles } from "../components/analytics/KpiTiles";
import { overviewCsv } from "../components/analytics/metrics";
import { isoDay, overviewQuery, parseDay, periodOf, shiftDays, validRange } from "../components/analytics/period";
import { TopRisksCard } from "../components/analytics/TopRisksCard";
import { TrendChart } from "../components/analytics/TrendChart";
import type { AnalyticsFilter, AnalyticsOverview } from "../components/analytics/types";
import { Icon } from "../components/Icon";
import { ExamSessionsTable } from "../components/results/ExamSessionsTable";
import { ExamStatsCard } from "../components/results/ExamStatsCard";
import { useAsyncData } from "../hooks/useAsyncData";
import { intlLocale } from "../i18n";
import { useCan } from "../lib/currentUser";
import { request, saveBlob } from "../lib/exams/http";
import { describeError } from "../lib/errors";
import { PERMISSIONS } from "../lib/permissions";
import type { ExamSummary } from "../lib/types";

function initialFilter(): AnalyticsFilter {
  const to = isoDay(new Date());
  return { scope: "all", examId: "", groupId: "", preset: "30", from: shiftDays(to, -29), to };
}

/**
 * «Аналитика и отчёты» (ТЗ §8): period overview of proctoring in the user's report scope
 * (KPIs, AI flags by type, weekly dynamics per 100 attempts, top risks, decisions on flags)
 * and, for the chosen exam, its statistics, attempts, session report, CSV and reopening.
 */
export function ReportsPage() {
  const { t, i18n } = useTranslation();
  const detailsHeadingId = useId();
  const detailsRef = useRef<HTMLElement>(null);
  const [filter, setFilter] = useState<AnalyticsFilter>(initialFilter);
  const [sessionId, setSessionId] = useState("");
  const [revealDetails, setRevealDetails] = useState(false);
  const exams = useAsyncData((signal) => request<ExamSummary[]>("/exams", { signal }), []);
  // Отчёты открыты управляющим экзаменом и надзору (exams.oversee): комиссии — все экзамены,
  // хотя изменять их она не может (can_manage=false).
  const oversee = useCan(PERMISSIONS.examsOversee);
  const reportable = useMemo(
    () => (exams.data ?? []).filter((exam) => oversee || exam.can_manage !== false),
    [exams.data, oversee],
  );
  const examId = filter.examId;
  const exam = reportable.find((item) => item.id === examId);
  const periodValid = filter.preset !== "custom" || validRange(filter.from, filter.to);
  const query = periodValid ? overviewQuery(filter) : null;
  const overview = useAsyncData(
    (signal) => request<AnalyticsOverview>(`/reports/overview?${query}`, { signal }),
    [query],
    query !== null,
  );
  const data = overview.data;

  useEffect(() => {
    if (!revealDetails || !examId) return;
    detailsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    detailsRef.current?.focus({ preventScroll: true });
    setRevealDetails(false);
  }, [revealDetails, examId]);

  const changeFilter = (next: AnalyticsFilter) => {
    if (next.examId !== filter.examId) setSessionId("");
    setFilter(next);
  };
  const chooseExam = (id: string) => changeFilter({ ...filter, examId: id, groupId: "", scope: id ? "exam" : filter.scope });
  const openExam = (id: string) => {
    chooseExam(id);
    setRevealDetails(true);
  };

  const { from, to } = periodOf(filter);
  const dateFormat = new Intl.DateTimeFormat(intlLocale(i18n.language), { day: "numeric", month: "long", year: "numeric" });
  const periodText = periodValid ? `${dateFormat.format(parseDay(from))} – ${dateFormat.format(parseDay(to))}` : "";
  const group = data?.groups.find((item) => item.id === filter.groupId);
  const scopeText = exam
    ? exam.title
    : group
      ? t("analytics.subtitle.group", { name: group.name })
      : t(oversee ? "analytics.subtitle.organization" : "analytics.subtitle.mine");

  const exportCsv = () => {
    if (!data) return;
    const csv = overviewCsv(
      data,
      (key) => t(`analytics.csv.${key}`),
      (type) => t(`proctoring.eventType.${type}`, { defaultValue: type }),
    );
    saveBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), `analytics-${data.date_from}_${data.date_to}.csv`);
  };

  return (
    <div className="analytics-page">
      <header className="analytics-header">
        <div>
          <h1>{t("analytics.title")}</h1>
          <p>
            {scopeText}
            {periodText && ` · ${periodText}`}
          </p>
        </div>
        <div className="page-actions analytics-actions">
          <button type="button" className="secondary" onClick={exportCsv} disabled={!data}>
            <Icon name="download" size={18} />
            {t("analytics.exportCsv")}
          </button>
          <button type="button" className="primary" onClick={() => window.print()} disabled={!data}>
            <Icon name="download" size={18} />
            {t("analytics.print")}
          </button>
        </div>
      </header>

      <AnalyticsFilters
        filter={filter}
        onChange={changeFilter}
        exams={reportable}
        groups={data?.groups ?? []}
        wholeOrganization={oversee}
      />
      {exams.error !== null && <Alert tone="error">{describeError(exams.error, t)}</Alert>}
      {overview.error !== null && <Alert tone="error">{describeError(overview.error, t)}</Alert>}

      <div className="analytics-overview" aria-busy={overview.loading || undefined}>
        {data ? (
          <>
            <KpiTiles data={data} />
            <div className="analytics-row charts">
              <FlagTypesCard rows={data.flag_types} />
              <TrendChart weeks={data.weeks} />
            </div>
            <div className="analytics-row bottom">
              <TopRisksCard rows={data.top_risks} total={data.top_risks_total} onOpenExam={openExam} />
              <DecisionsCard data={data} />
            </div>
          </>
        ) : (
          overview.loading && (
            <div className="analytics-skeleton" role="status" aria-label={t("common.loading")}>
              {Array.from({ length: 4 }, (_, index) => (
                <span key={index} className="skeleton" />
              ))}
            </div>
          )
        )}
        <p className="principle-inline analytics-principle">{t("analytics.principle")}</p>
      </div>

      <section className="analytics-details" ref={detailsRef} tabIndex={-1} aria-labelledby={detailsHeadingId}>
        <div className="analytics-details-head">
          <h2 id={detailsHeadingId}>{exam ? t("analytics.details.exam", { title: exam.title }) : t("analytics.details.title")}</h2>
          <p className="muted">{exam ? t("reports.intro") : t("analytics.details.hint")}</p>
        </div>
        {examId && <ExamStatsCard key={`stats-${examId}`} examId={examId} />}
        {examId && <ExamSessionsTable key={`sessions-${examId}`} examId={examId} selectedId={sessionId} onOpen={setSessionId} />}
        <div className="two-columns">
          <SessionReportCard sessionId={sessionId || undefined} />
          <ExamExport exams={reportable} examId={examId || undefined} onExamChange={chooseExam} />
        </div>
        <p className="muted small-text">{t("reports.scopeHint")}</p>
      </section>
    </div>
  );
}
