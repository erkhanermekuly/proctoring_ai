import { useTranslation } from "react-i18next";

import { api, type User } from "../api";
import { Alert } from "../components/Alert";
import { EmptyState } from "../components/EmptyState";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/PageHeader";
import { SectionHub } from "../components/SectionHub";
import type { NavItem } from "../components/Shell";
import { StatusBadge } from "../components/StatusBadge";
import { useAsyncData } from "../hooks/useAsyncData";
import { useServiceStatus } from "../hooks/useServiceStatus";
import { describeError } from "../lib/errors";
import { firstName, formatDate, formatDateTime } from "../lib/format";
import { PERMISSIONS, can, hasRole } from "../lib/permissions";
import type { Assignment, ExamSummary, Incident, MonitoredSession } from "../lib/types";

export type OverviewTarget = "exam" | "monitoring";

interface OverviewPageProps {
  user: User;
  go: (view: OverviewTarget) => void;
  /** Пункты меню пользователя (те же права, что в боковом меню) — для кругового навигатора. */
  sections?: NavItem<string>[];
  onOpen?: (view: string) => void;
}

interface ReviewerSummary {
  exams: ExamSummary[];
  liveSessions: number | null;
  needsReview: number;
}

/** Every figure on this page comes from the API; nothing is invented. */
export function OverviewPage({ user, go, sections = [], onOpen }: OverviewPageProps) {
  const hubItems = sections.filter((item) => item.id !== "overview");
  const { t, i18n } = useTranslation();
  // Как меню студента в App.tsx: по роли STUDENT, а не по праву sessions.self (оно есть и у
  // администратора, но раздела «Экзамены» у него нет — кнопка «Перейти к экзамену» не работала бы).
  const student = hasRole(user, "STUDENT") && can(user, PERMISSIONS.sessionsSelf);
  const reviewer = can(user, PERMISSIONS.proctoringReview);
  const services = useServiceStatus();

  const assignments = useAsyncData((signal) => api<Assignment[]>("/me/assignments", { signal }), [], student);
  const summary = useAsyncData<ReviewerSummary>(
    async (signal) => {
      const [exams, incidents] = await Promise.all([
        api<ExamSummary[]>("/exams", { signal }),
        api<Incident[]>("/incidents?status=NEEDS_REVIEW&limit=50", { signal }),
      ]);
      let liveSessions: number | null = null;
      const published = exams.filter((exam) => exam.status === "PUBLISHED").slice(0, 10);
      if (published.length > 0) {
        const lists = await Promise.all(
          published.map((exam) => api<MonitoredSession[]>(`/exams/${exam.id}/sessions`, { signal }).catch(() => null)),
        );
        if (lists.some((list) => list !== null)) {
          liveSessions = lists
            .flatMap((list) => list ?? [])
            .filter((session) => session.status === "IN_PROGRESS" || session.status === "TEMP_OFFLINE").length;
        }
      }
      return { exams, liveSessions, needsReview: incidents.length };
    },
    [],
    reviewer,
  );

  const upcoming = (assignments.data ?? [])
    .filter((item) => item.active_session || item.can_start)
    .sort((a, b) => a.exam.starts_at.localeCompare(b.exam.starts_at))[0];

  return (
    <>
      <section className={`hub-hero orn-carpet${onOpen && hubItems.length > 0 ? "" : " plain"}`}>
        <div className="hub-hero-text">
          <PageHeader
            eyebrow={t("overview.eyebrow")}
            title={t("overview.greeting", { name: firstName(user.full_name) })}
            intro={t("overview.intro")}
            aside={<span className="date-chip">{formatDate(new Date(), i18n.language)}</span>}
          />
        </div>
        {onOpen && hubItems.length > 0 && (
          <div className="hub-hero-stage">
            {/* Кадр «рука держит кольцо» (public/intro/hub-hand-hd.jpg): кольцо разделов парит над ладонью. */}
            <img className="hub-hero-hand" src="/intro/hub-hand-hd.jpg" alt="" aria-hidden="true" decoding="async" />
            <SectionHub items={hubItems} onOpen={onOpen} />
          </div>
        )}
      </section>
      <div className="metric-grid">
        {student && (
          <article className="metric accent">
            <span className="metric-icon" aria-hidden="true">
              <Icon name="exams" size={22} variant="fill" />
            </span>
            <div>
              <small>{t("overview.assignedExams")}</small>
              <strong>{assignments.loading ? "…" : assignments.data?.length ?? t("common.empty")}</strong>
              <p>{assignments.data ? t("overview.assignedHint", { count: assignments.data.filter((a) => a.can_start || a.active_session).length }) : ""}</p>
            </div>
          </article>
        )}
        {reviewer && (
          <article className="metric accent">
            <span className="metric-icon" aria-hidden="true">
              <Icon name="flag" size={22} variant="fill" />
            </span>
            <div>
              <small>{t("overview.needsReview")}</small>
              <strong>{summary.loading ? "…" : summary.data?.needsReview ?? t("common.empty")}</strong>
              <p>{t("overview.needsReviewHint")}</p>
            </div>
          </article>
        )}
        <article className="metric">
          <span className={`metric-icon ${services.state === "ok" ? "green" : ""}`} aria-hidden="true">
            <Icon name={services.state === "ok" ? "checkCircle" : services.state === "checking" ? "clock" : "warning"} size={22} variant="fill" />
          </span>
          <div>
            <small>{t("services.title")}</small>
            <strong>{t(`services.${services.state}`)}</strong>
            <p>{services.version ? `API ${services.version}` : ""}</p>
          </div>
        </article>
        <article className="metric">
          <span className="metric-icon violet" aria-hidden="true">
            <Icon name="ai" size={22} variant="fill" />
          </span>
          <div>
            <small>{t("overview.aiProfile")}</small>
            <strong>{t("overview.aiProfileValue")}</strong>
            <p>{t("overview.aiProfileHint")}</p>
          </div>
        </article>
      </div>

      {student && (
        <section className="content-card">
          <div className="card-heading">
            <div>
              <h3>{t("overview.nextExam")}</h3>
              <p>{t("overview.nextExamHint")}</p>
            </div>
          </div>
          {assignments.error !== null && <Alert tone="error">{describeError(assignments.error, t)}</Alert>}
          {!assignments.loading && assignments.error === null && !upcoming && <EmptyState compact text={t("overview.noAssignments")} />}
          {upcoming && (
            <div className="exam-row">
              <div className="grow">
                <h4>{upcoming.exam.title}</h4>
                <p>
                  {formatDateTime(upcoming.exam.starts_at, i18n.language)} · {t("common.minutes", { count: upcoming.exam.duration_minutes })} ·{" "}
                  {t("exam.attemptsUsed", { used: upcoming.attempts_used, max: upcoming.exam.max_attempts })}
                </p>
                <div className="tags">
                  {upcoming.active_session ? <StatusBadge kind="session" value={upcoming.active_session.status} /> : <StatusBadge kind="exam" value={upcoming.exam.status} />}
                </div>
              </div>
              <button type="button" className="btn btn-primary" onClick={() => go("exam")}>
                {t("overview.prepare")} →
              </button>
            </div>
          )}
        </section>
      )}

      {reviewer && (
        <section className="content-card">
          <div className="card-heading">
            <div>
              <h3>{t("overview.summary")}</h3>
              <p>{t("overview.summaryHint")}</p>
            </div>
          </div>
          {summary.error !== null && <Alert tone="error">{describeError(summary.error, t)}</Alert>}
          <div className="activity-grid">
            <div>
              <b>{summary.loading ? "…" : summary.data?.exams.length ?? t("common.empty")}</b>
              <span>{t("overview.examsAvailable")}</span>
            </div>
            <div>
              <b>{summary.loading ? "…" : summary.data?.liveSessions ?? t("common.empty")}</b>
              <span>{t("overview.sessionsLive")}</span>
            </div>
            <div>
              <b>{summary.loading ? "…" : summary.data?.needsReview ?? t("common.empty")}</b>
              <span>{t("overview.incidentsQueue")}</span>
            </div>
            <button type="button" className="secondary" onClick={() => go("monitoring")}>
              {t("overview.openMonitoring")}
            </button>
          </div>
        </section>
      )}

    </>
  );
}
