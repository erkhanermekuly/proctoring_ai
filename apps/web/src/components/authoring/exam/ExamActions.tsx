import { useState } from "react";
import { useTranslation } from "react-i18next";

import { ApiError } from "../../../api";
import { minutesBetween } from "../../../lib/exams/datetime";
import { problemsOf, sendJson } from "../../../lib/exams/http";
import { describeError } from "../../../lib/errors";
import { formatDateTime } from "../../../lib/format";
import type { Problem, StaffExam } from "../../../lib/types/exams";
import { Alert } from "../../Alert";
import { ConfirmDialog } from "../../ConfirmDialog";
import { Icon } from "../../Icon";
import { StatusBadge } from "../../StatusBadge";
import { ProblemList } from "../ProblemList";
import { useMounted } from "../useMounted";

interface ExamActionsProps {
  exam: StaffExam;
  onChanged: (exam: StaffExam) => void;
  /** Students assigned (null — unknown to this viewer). */
  assigned: number | null;
  /** The form has unsaved changes: they are not published. */
  dirty?: boolean;
  /** The viewer may publish/archive (owner, exam teacher, administrator). */
  canManage: boolean;
}

type Pending = "publish" | "archive" | null;
type Check = { id: string; tone: "ok" | "warn" | "bad"; text: string };

/**
 * Step «Публикация»: a readiness list built from the saved exam (the server re-checks it on
 * publication and answers EXAM_NOT_READY with the reasons), publication and archiving.
 */
export function ExamActions({ exam, onChanged, assigned, dirty = false, canManage }: ExamActionsProps) {
  const { t, i18n } = useTranslation();
  const mounted = useMounted();
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [error, setError] = useState<unknown>(null);
  const numbers = Object.fromEntries(exam.questions.map((question, index) => [question.id, index + 1]));

  const run = async (action: "publish" | "archive") => {
    setBusy(true);
    setError(null);
    setProblems([]);
    try {
      const result = await sendJson<StaffExam>(`/exams/${exam.id}/${action}`, "POST");
      if (!mounted.current) return;
      setPending(null);
      onChanged(result);
    } catch (cause) {
      if (!mounted.current) return;
      setPending(null);
      const found = problemsOf(cause);
      if (found.length) setProblems(found);
      else setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const windowMinutes = minutesBetween(exam.starts_at, exam.ends_at);
  const questionCount = exam.questions.length;
  const checks: Check[] = [
    questionCount > 0
      ? { id: "questions", tone: "ok", text: t("adminUi.publish.questions", { count: questionCount }) }
      : { id: "questions", tone: "bad", text: t("adminUi.publish.noQuestions") },
    new Date(exam.ends_at).getTime() > Date.now()
      ? {
          id: "window",
          tone: exam.duration_minutes <= windowMinutes ? "ok" : "warn",
          text: t("adminUi.publish.window", {
            from: formatDateTime(exam.starts_at, i18n.language),
            to: formatDateTime(exam.ends_at, i18n.language),
            minutes: exam.duration_minutes,
          }),
        }
      : { id: "window", tone: "bad", text: t("adminUi.publish.windowPassed") },
    exam.questions_per_attempt && exam.questions_per_attempt > questionCount
      ? { id: "selection", tone: "bad", text: t("adminUi.publish.selectionTooLarge", { count: exam.questions_per_attempt, total: questionCount }) }
      : {
          id: "selection",
          tone: "ok",
          text: exam.questions_per_attempt
            ? t("adminUi.publish.selection", { count: exam.questions_per_attempt })
            : t("adminUi.publish.allQuestions"),
        },
    assigned === null
      ? { id: "assigned", tone: "warn", text: t("adminUi.publish.assignedUnknown") }
      : assigned > 0
        ? { id: "assigned", tone: "ok", text: t("adminUi.publish.assigned", { count: assigned }) }
        : { id: "assigned", tone: "warn", text: t("adminUi.publish.notAssigned") },
  ];

  const activeSessions =
    error instanceof ApiError && error.code === "EXAM_HAS_ACTIVE_SESSIONS"
      ? Number((error.detail as { count?: number } | undefined)?.count ?? 0)
      : null;
  return (
    <section className="exam-actions ap-card ap-publish" aria-label={t("authoring.exams.actions")}>
      <div className="ap-card-head">
        <h2 className="ap-card-title">{t("adminUi.publish.title")}</h2>
        <StatusBadge kind="exam" value={exam.status} />
      </div>
      <p className="ap-card-note">{t(`adminUi.publish.lead.${exam.status}`, { defaultValue: "" })}</p>
      <ul className="ap-checklist">
        {checks.map((check) => (
          <li key={check.id} data-tone={check.tone}>
            <span className="ap-check-dot" aria-hidden="true">
              <Icon name={check.tone === "ok" ? "check" : check.tone === "warn" ? "warning" : "close"} size={14} strokeWidth={2.4} />
            </span>
            <span>
              <span className="sr-only">{t(`adminUi.publish.tone.${check.tone}`)}: </span>
              {check.text}
            </span>
          </li>
        ))}
      </ul>
      {exam.status === "DRAFT" && dirty && <Alert tone="warning">{t("adminUi.publish.unsaved")}</Alert>}
      {canManage && (
        <div className="button-row">
          {exam.status === "DRAFT" && (
            <button type="button" className="btn btn-primary btn-lg" onClick={() => setPending("publish")} disabled={busy}>
              {t("authoring.exams.publish")}
            </button>
          )}
          {exam.status !== "ARCHIVED" && (
            <button type="button" className="secondary" onClick={() => setPending("archive")} disabled={busy}>
              {t("authoring.exams.archive")}
            </button>
          )}
        </div>
      )}
      {exam.status === "ARCHIVED" && <p className="muted">{t("authoring.exams.archivedNote")}</p>}
      {problems.length > 0 && (
        <Alert tone="error">
          <b>{t("authoring.exams.notReady")}</b>
          <ProblemList problems={problems} questionNumbers={numbers} />
        </Alert>
      )}
      {activeSessions !== null ? (
        <Alert tone="warning">{t("authoring.exams.activeSessions", { count: activeSessions })}</Alert>
      ) : (
        error !== null && <Alert tone="error">{describeError(error, t)}</Alert>
      )}
      <ConfirmDialog
        open={pending === "publish"}
        title={t("authoring.exams.publishTitle")}
        confirmLabel={t("authoring.exams.publish")}
        busy={busy}
        onConfirm={() => void run("publish")}
        onCancel={() => setPending(null)}
      >
        <p>{t("authoring.exams.publishText")}</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={pending === "archive"}
        title={t("authoring.exams.archiveTitle")}
        confirmLabel={t("authoring.exams.archive")}
        danger
        busy={busy}
        onConfirm={() => void run("archive")}
        onCancel={() => setPending(null)}
      >
        <p>{t("authoring.exams.archiveText")}</p>
      </ConfirmDialog>
    </section>
  );
}
