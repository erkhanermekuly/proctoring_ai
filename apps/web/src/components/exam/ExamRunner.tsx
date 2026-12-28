import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { attemptLimits } from "../../exam/attemptRules";
import { useAutosave } from "../../hooks/useAutosave";
import { RUNNING_STATUSES, SUBMISSION_GRACE_MS, type ExamSessionApi } from "../../hooks/useExamSession";
import { useExamSubmit } from "../../hooks/useExamSubmit";
import type { ProctoringApi } from "../../hooks/useProctoring";
import { isAnswered } from "../../lib/answers";
import { useCurrentUser } from "../../lib/currentUser";
import { parseServerDate } from "../../lib/time";
import type { SessionDetail } from "../../lib/types";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { ConflictDialog } from "./ConflictDialog";
import { ExamTimer } from "./ExamTimer";
import { ProctoringStatusBar } from "./ProctoringStatusBar";
import { LiveViewResponder } from "./LiveViewResponder";
import { ProctorPresenceNotice } from "./ProctorPresenceNotice";
import { ProctorMessages } from "./ProctorMessages";
import { QuestionCard } from "./QuestionCard";
import { QuestionNavigator } from "./QuestionNavigator";
import { RunnerNotices } from "./RunnerNotices";
import { SelfCamera } from "./SelfCamera";
import { StudentHeader } from "./StudentHeader";
import { SubmitDialog } from "./SubmitDialog";
import { SyncAnnouncer } from "./SyncAnnouncer";

interface ExamRunnerProps {
  sessionId: string;
  detail: SessionDetail;
  session: ExamSessionApi;
  proctoring: ProctoringApi;
}

const FLAGS_PREFIX = "proctoring.flags.";

/** «Come back later» marks are a local reminder of the student (never sent to the server). */
function loadFlags(sessionId: string): Set<string> {
  try {
    const raw = sessionStorage.getItem(FLAGS_PREFIX + sessionId);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

function saveFlags(sessionId: string, flags: Set<string>): void {
  try {
    sessionStorage.setItem(FLAGS_PREFIX + sessionId, JSON.stringify([...flags]));
  } catch {
    /* storage unavailable: the marks live until the page is reloaded */
  }
}

export function ExamRunner({ sessionId, detail, session, proctoring }: ExamRunnerProps) {
  const { t } = useTranslation();
  const user = useCurrentUser();
  const questions = detail.exam.questions;
  const limits = useMemo(() => attemptLimits(detail.exam), [detail.exam]);
  const autosave = useAutosave(sessionId, detail.answers, { valueMaxBytes: limits.answer_value_max_bytes });
  const [index, setIndex] = useState(0);
  // Проверяющие, которые сейчас смотрят камеру студента (живой просмотр).
  const [watchers, setWatchers] = useState<string[]>([]);
  const [flags, setFlags] = useState<Set<string>>(() => loadFlags(sessionId));
  const running = RUNNING_STATUSES.has(session.status);
  const { applyServerVersions, flush, clearLocal } = autosave;
  const { submit, reload, lastReconcile, remainingMs, serverDeadline, clock } = session;

  useEffect(() => {
    if (lastReconcile) applyServerVersions(lastReconcile.versions);
  }, [lastReconcile, applyServerVersions]);

  // Time of the last answer confirmed by the server: the newest stored answer at load, then
  // every transition of an answer to «synced».
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(() => {
    const times = detail.answers.map((record) => parseServerDate(record.server_timestamp)).filter((value) => Number.isFinite(value));
    return times.length ? Math.max(...times) : null;
  });
  const previousSync = useRef<Record<string, string>>({});
  useEffect(() => {
    let confirmed = false;
    const next: Record<string, string> = {};
    for (const [id, state] of Object.entries(autosave.answers)) {
      next[id] = state.sync;
      const before = previousSync.current[id];
      if (state.sync === "synced" && before !== undefined && before !== "synced") confirmed = true;
    }
    previousSync.current = next;
    if (confirmed) setLastSavedAt(Date.now());
  }, [autosave.answers]);

  const submission = useExamSubmit({
    flushAnswers: flush,
    flushProctoring: proctoring.flush,
    submit,
    reload,
    clearLocal,
    graceEndsAt: () => (serverDeadline ? clock.toLocal(serverDeadline) + SUBMISSION_GRACE_MS - 5_000 : Date.now()),
    timePausedOffline: () => detail.proctoring?.offline_action === "PAUSE",
    refreshRemaining: async () => {
      const deadline = await session.pulse();
      return deadline ? clock.remainingTo(deadline) : null;
    },
  });
  const { autoSubmit } = submission;

  // B7: the deadline submits automatically; offline, it retries on `online` within grace.
  useEffect(() => {
    if (running && remainingMs <= 0) autoSubmit();
  }, [running, remainingMs, autoSubmit]);

  const current = Math.min(index, Math.max(0, questions.length - 1));
  const question = questions[current];
  const unanswered = useMemo(
    () => questions.filter((item) => !isAnswered(autosave.answers[item.id]?.value)).length,
    [questions, autosave.answers],
  );
  const flaggedCount = questions.filter((item) => flags.has(item.id)).length;
  const conflict = autosave.conflicts[0] ?? null;
  const conflictQuestion = conflict ? questions.find((item) => item.id === conflict.questionId) ?? null : null;
  const autoActive = submission.auto === "running" || submission.auto === "waiting";
  const disabled = !running || session.submitting || autoActive;
  const numberOf = (questionId: string) => questions.findIndex((item) => item.id === questionId) + 1;

  const toggleFlag = useCallback(
    (questionId: string) => {
      setFlags((currentFlags) => {
        const next = new Set(currentFlags);
        if (next.has(questionId)) next.delete(questionId);
        else next.add(questionId);
        saveFlags(sessionId, next);
        return next;
      });
    },
    [sessionId],
  );

  const groups = (user?.groups ?? []).map((group) => group.name).join(", ");
  const subtitle = [user?.full_name, groups].filter(Boolean).join(" · ");
  const flagged = question ? flags.has(question.id) : false;
  const showCamera = detail.exam.requires_camera;

  return (
    <div className={`student-flow exam-runner${showCamera ? " with-self-camera" : ""}`}>
      <StudentHeader
        title={detail.exam.title}
        subtitle={subtitle || undefined}
        showUser={false}
        actions={
          <div className="runner-side">
            {proctoring.ai === "active" && (
              <span className="ai-pill">
                <span className="pulse-dot" aria-hidden="true" />
                {t("student.runner.aiActive")}
              </span>
            )}
            <ExamTimer remainingMs={session.remainingMs} warning={session.warning} />
            <button type="button" className="secondary" onClick={submission.open} disabled={disabled || questions.length === 0}>
              {session.submitting ? t("exam.runner.submitting") : t("exam.runner.submit")}
            </button>
          </div>
        }
      />

      <div className="runner-layout">
        <aside className="runner-aside">
          <QuestionNavigator
            questions={questions}
            current={current}
            answered={(id) => isAnswered(autosave.answers[id]?.value)}
            syncOf={(id) => autosave.answers[id]?.sync ?? null}
            flagged={(id) => flags.has(id)}
            lastSavedAt={lastSavedAt}
            pending={autosave.pendingCount}
            onSelect={setIndex}
          />
          <ProctoringStatusBar
            compact
            proctoring={proctoring}
            online={session.online}
            socketStatus={session.socketStatus}
            onResumeScreen={detail.exam.requires_screen_share ? () => void proctoring.acquireScreen() : undefined}
          />
        </aside>

        <div className="runner-column">
          <div className="runner-notices">
            <ProctorPresenceNotice sessionId={sessionId} />
            <LiveViewResponder cameraState={proctoring.camera} screenState={proctoring.screen} sessionId={sessionId} getStreams={proctoring.getLiveStreams} onViewers={setWatchers} />
            <ProctorMessages sessionId={sessionId} identityMaxBytes={limits.identity_check_max_bytes} />
            <RunnerNotices session={session} auto={submission.auto} />
            {autosave.rejected.length > 0 && (
              <Alert tone="warning">
                <b>{t("delivery.runner.rejectedTitle")}</b> {t("delivery.runner.rejectedHint")}{" "}
                {autosave.rejected.map((item) => (
                  <button key={item.questionId} type="button" className="link" onClick={() => setIndex(numberOf(item.questionId) - 1)}>
                    {t("delivery.runner.openQuestion", { number: numberOf(item.questionId) })}
                  </button>
                ))}
              </Alert>
            )}
          </div>

          <section className="runner-main" aria-label={t("student.runner.questionArea")}>
            {question ? (
              <QuestionCard
                key={question.id}
                sessionId={sessionId}
                question={question}
                number={current + 1}
                total={questions.length}
                value={autosave.answers[question.id]?.value}
                sync={autosave.answers[question.id]?.sync ?? null}
                error={autosave.answers[question.id]?.error}
                flagged={flagged}
                onChange={(value) => autosave.setAnswer(question.id, value)}
                onReload={() => void reload()}
                disabled={disabled}
                limits={limits}
              />
            ) : (
              <div className="questions-loading" role="status">
                <p>{t("delivery.runner.loadingQuestions")}</p>
                <button type="button" className="secondary" onClick={() => void reload()}>
                  {t("delivery.runner.reload")}
                </button>
              </div>
            )}
            {question && (
              <div className="runner-pager">
                <button
                  type="button"
                  className={`flag-button${flagged ? " on" : ""}`}
                  aria-pressed={flagged}
                  onClick={() => toggleFlag(question.id)}
                >
                  <Icon name="flag" size={18} />
                  {flagged ? t("student.runner.flagged") : t("student.runner.flag")}
                </button>
                <div className="runner-pager-nav">
                  <button type="button" className="secondary" onClick={() => setIndex(Math.max(0, current - 1))} disabled={current === 0}>
                    <Icon name="chevronLeft" size={18} />
                    {t("student.runner.prev")}
                  </button>
                  {current >= questions.length - 1 ? (
                    // Последний вопрос: вместо неактивного «Следующий вопрос» — отправка работы
                    // (та же кнопка, что и в шапке; подтверждение в диалоге).
                    <button type="button" className="btn btn-primary" onClick={submission.open} disabled={disabled || questions.length === 0}>
                      {session.submitting ? t("exam.runner.submitting") : t("exam.runner.submit")}
                      <Icon name="check" size={18} />
                    </button>
                  ) : (
                    <button type="button" className="btn btn-primary" onClick={() => setIndex(current + 1)}>
                      {t("exam.runner.next")}
                      <Icon name="chevronRight" size={18} />
                    </button>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      {showCamera && <SelfCamera stream={proctoring.cameraStream} camera={proctoring.camera} alerts={proctoring.cameraAlerts} watchers={watchers} screenShared={proctoring.screen === "active"} />}

      <SubmitDialog submit={submission} unanswered={unanswered} pending={autosave.pendingCount} flagged={flaggedCount} />
      <ConflictDialog
        sessionId={sessionId}
        conflict={conflict}
        question={conflictQuestion}
        localValue={conflict ? autosave.answers[conflict.questionId]?.value : undefined}
        onResolve={autosave.resolve}
      />
      <SyncAnnouncer
        pending={autosave.pendingCount}
        conflicts={autosave.conflicts.length}
        rejected={autosave.rejected.length}
        online={session.online}
      />
    </div>
  );
}
