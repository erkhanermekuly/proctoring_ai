import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { ApiError, api } from "../api";
import { Alert } from "../components/Alert";
import { PageHeader } from "../components/PageHeader";
import { AssignmentList } from "../components/exam/AssignmentList";
import { ExamFlow } from "../components/exam/ExamFlow";
import { ExamRules } from "../components/exam/ExamRules";
import { useAsyncData } from "../hooks/useAsyncData";
import { useCurrentUser } from "../lib/currentUser";
import { describeError } from "../lib/errors";
import { consumeLmsAssignment, lmsReturnUrl } from "../lib/lmsLaunch";
import { useExamMode } from "../lib/examModeContext";
import { ServerClock, timeoutSignal } from "../lib/time";
import type { Assignment, Session } from "../lib/types";
import "../styles/delivery.css";

type View =
  | { kind: "list" }
  | { kind: "rules"; assignment: Assignment; startsAt: string | null }
  | { kind: "flow"; assignment: Assignment; sessionId: string };

interface StudentExamProps {
  /** Navigation to «Мои результаты» (provided by the application shell when available). */
  onOpenResults?: () => void;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The open attempt, kept outside the component: the shell swaps its layout when the flow goes
 * immersive (no sidebar), which remounts the page. The flow is reopened after that remount
 * (only for the same user) instead of falling back to the list.
 */
let openFlow: { userId: string; assignment: Assignment; sessionId: string } | null = null;

function errorDetail(error: ApiError): Record<string, unknown> {
  return error.detail && typeof error.detail === "object" ? (error.detail as Record<string, unknown>) : {};
}

export function StudentExam({ onOpenResults }: StudentExamProps = {}) {
  const { t } = useTranslation();
  const clock = useMemo(() => new ServerClock(), []);
  const user = useCurrentUser();
  const { setImmersive } = useExamMode();
  const [view, setView] = useState<View>(() =>
    openFlow && user && openFlow.userId === user.id
      ? { kind: "flow", assignment: openFlow.assignment, sessionId: openFlow.sessionId }
      : { kind: "list" },
  );
  const showFlow = (assignment: Assignment, sessionId: string) => {
    openFlow = user ? { userId: user.id, assignment, sessionId } : null;
    // Switch the frame first: the page is remounted once, before the attempt starts its work.
    setImmersive(true);
    setView({ kind: "flow", assignment, sessionId });
  };
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const assignments = useAsyncData(
    async (signal) => {
      const list = await api<Assignment[]>("/me/assignments", { signal: timeoutSignal(undefined, signal) });
      if (list[0]?.server_time) clock.sync(list[0].server_time);
      return list;
    },
    [],
    view.kind !== "flow",
  );
  const { reload } = assignments;

  // `can_start` flips at `starts_at` (server time): refresh the list exactly then.
  useEffect(() => {
    if (view.kind !== "list" || !assignments.data) return;
    const waits = assignments.data
      .filter((item) => item.start_blocked_reason === "NOT_STARTED")
      .map((item) => clock.remainingTo(item.exam.starts_at))
      .filter((ms) => Number.isFinite(ms));
    if (waits.length === 0) return;
    const timer = setTimeout(reload, Math.min(MAX_TIMER_MS, Math.min(...waits) + 500));
    return () => clearTimeout(timer);
  }, [view.kind, assignments.data, clock, reload]);

  const open = (assignment: Assignment) => {
    setError(null);
    if (assignment.active_session) showFlow(assignment, assignment.active_session.id);
    else setView({ kind: "rules", assignment, startsAt: null });
  };

  // Студент пришёл по ссылке LMS: его экзамен открывается сразу (один раз), без выбора в списке.
  useEffect(() => {
    if (view.kind !== "list" || !assignments.data) return;
    const target = consumeLmsAssignment();
    const assignment = target ? assignments.data.find((item) => item.id === target) : undefined;
    if (assignment) open(assignment);
    // open меняется на каждой отрисовке; запуск нужен только при загрузке списка
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.kind, assignments.data]);

  const proceed = async (assignment: Assignment) => {
    setBusyId(assignment.id);
    setError(null);
    try {
      const session = await api<Session>("/sessions", {
        method: "POST",
        body: JSON.stringify({ assignment_id: assignment.id }),
        signal: timeoutSignal(),
      });
      showFlow(assignment, session.id);
    } catch (cause) {
      const detail = cause instanceof ApiError ? errorDetail(cause) : {};
      if (cause instanceof ApiError && cause.code === "SESSION_ALREADY_OPEN" && typeof detail.session_id === "string") {
        // The attempt already exists (other tab/device, lost response): continue it.
        showFlow(assignment, detail.session_id);
      } else if (cause instanceof ApiError && cause.code === "EXAM_NOT_STARTED") {
        if (typeof detail.server_time === "string") clock.sync(detail.server_time);
        setView({ kind: "rules", assignment, startsAt: typeof detail.starts_at === "string" ? detail.starts_at : assignment.exam.starts_at });
      } else {
        setError(cause);
      }
    } finally {
      setBusyId(null);
    }
  };

  const backToList = useCallback(() => {
    openFlow = null;
    setView({ kind: "list" });
    setError(null);
    reload();
  }, [reload]);

  if (view.kind === "flow") {
    // The flow draws its own immersive header (no sidebar, no page title).
    const openResults = onOpenResults
      ? () => {
          openFlow = null;
          onOpenResults();
        }
      : undefined;
    return <ExamFlow key={view.sessionId} assignment={view.assignment} sessionId={view.sessionId} onExit={backToList} onOpenResults={openResults} />;
  }

  if (view.kind === "rules") {
    // Fresh data for the same assignment (can_start refreshed at the start time).
    const current = assignments.data?.find((item) => item.id === view.assignment.id) ?? view.assignment;
    return (
      <>
        <PageHeader eyebrow={t("exam.eyebrow")} title={current.exam.title} />
        <ExamRules
          key={view.startsAt ?? current.exam.starts_at}
          assignment={current}
          clock={clock}
          busy={busyId !== null}
          error={error}
          startsAt={view.startsAt}
          onProceed={() => void proceed(current)}
          onBack={backToList}
          onOpened={reload}
        />
      </>
    );
  }

  return (
    <>
      <PageHeader eyebrow={t("exam.eyebrow")} title={t("exam.title")} intro={t("exam.intro")} />
      {lmsReturnUrl() && (
        <Alert tone="info">
          {t("lms.fromCourse")}{" "}
          <a className="link" href={lmsReturnUrl() ?? undefined}>
            {t("lms.backToCourse")}
          </a>
        </Alert>
      )}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {assignments.loading && !assignments.data && (
        <p className="loading" role="status">
          {t("common.loading")}
        </p>
      )}
      {!assignments.loading && assignments.error !== null && (
        <Alert tone="error">
          {describeError(assignments.error, t)}{" "}
          <button type="button" className="link" onClick={reload}>
            {t("common.retry")}
          </button>
        </Alert>
      )}
      {assignments.data && (
        <AssignmentList assignments={assignments.data} busyId={busyId} onOpen={open} onOpenResults={onOpenResults} />
      )}
    </>
  );
}
