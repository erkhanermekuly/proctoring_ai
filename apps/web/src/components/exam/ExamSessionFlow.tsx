import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { attemptLimits } from "../../exam/attemptRules";
import { FINISHED_STATUSES, RUNNING_STATUSES, useExamSession } from "../../hooks/useExamSession";
import { useProctoring, type SensorSnapshot } from "../../hooks/useProctoring";
import { clearLocalAnswers, type SystemCheckResult } from "../../lib/examCore";
import { clearLocalSession } from "../../lib/proctoringCore";
import { useExamModeWhile } from "../../lib/examModeContext";
import { describeError } from "../../lib/errors";
import type { IdentityDecision, LifecycleResponse } from "../../lib/types";
import { releaseAttemptTemplate } from "../../proctoring/identity/attemptTemplate";
import { Alert } from "../Alert";
import { ConsentStep } from "./ConsentStep";
import type { ExamFlowProps } from "./ExamFlow";
import { ExamRulesSummary } from "./ExamRulesSummary";
import { ExamRunner } from "./ExamRunner";
import { examSubtitle, recallSystemCheck, rememberSystemCheck, systemCheckSummary } from "./examSubtitle";
import { IdentityCheckStep } from "./IdentityCheckStep";
import { HybridIdentityStep } from "./HybridIdentityStep";
import { LocalIdentityStep } from "./LocalIdentityStep";
import { ProctoringStatusBar } from "./ProctoringStatusBar";
import { ReadyStep } from "./ReadyStep";
import { ResultView } from "./ResultView";
import { StepIndicator, type ExamStep } from "./StepIndicator";
import { StudentHeader } from "./StudentHeader";
import { SystemCheckStep } from "./SystemCheckStep";

function stepFor(status: string, consented: boolean): ExamStep {
  switch (status) {
    case "CREATED":
      return consented ? "systemCheck" : "consent";
    case "SYSTEM_CHECK":
      return "systemCheck";
    case "IDENTITY_CHECK":
      return "identity";
    case "READY":
      return "ready";
    case "IN_PROGRESS":
    case "TEMP_OFFLINE":
      return "inProgress";
    default:
      return "result";
  }
}

/**
 * Drives the session lifecycle: consent → system check → identity → ready → exam → result.
 * The whole flow is immersive (no sidebar): its own header, the stepper on the left and the
 * current step in a large card; the running attempt draws the runner layout.
 */
export function ExamSessionFlow({ assignment, sessionId, onExit, onOpenResults }: ExamFlowProps) {
  const { t, i18n } = useTranslation();
  const exam = assignment.exam;
  const sensorsRef = useRef<SensorSnapshot | null>(null);
  const session = useExamSession(sessionId, { sensorsRef });
  const running = RUNNING_STATUSES.has(session.status);
  const finished = FINISHED_STATUSES.has(session.status);
  // Устройства открываются только при известной замороженной политике попытки.
  const policyKnown = session.policy !== null;
  const proctoring = useProctoring(
    sessionId,
    {
      requiresCamera: exam.requires_camera,
      requiresMicrophone: exam.requires_microphone,
      requiresScreenShare: exam.requires_screen_share,
    },
    policyKnown && (session.status === "READY" || running),
    running,
    session.detail?.proctoring,
    session.detail?.student_id,
  );
  const [consented, setConsented] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [systemCheck, setSystemCheck] = useState<SystemCheckResult | null>(() => recallSystemCheck(sessionId));
  const [identityDecision, setIdentityDecision] = useState<IdentityDecision | null>(null);
  const [admissionExpired, setAdmissionExpired] = useState(false);

  // Navigation and logout are locked while the attempt runs (the frame is immersive: ExamFlow).
  useExamModeWhile(running);
  useEffect(() => {
    sensorsRef.current = proctoring.sensors;
  });
  // The attempt is closed (by the student, the worker or a proctor): local answers of this
  // attempt are no longer needed on this (possibly shared) computer.
  useEffect(() => {
    if (!finished) return;
    void clearLocalAnswers(sessionId).catch(() => undefined);
    // Журнал событий LOCAL_ONLY хранит только неподтверждённое: после завершения он не нужен.
    void clearLocalSession(sessionId).catch(() => undefined);
    releaseAttemptTemplate(sessionId);
  }, [finished, sessionId]);
  // Политика потеряна: опорный шаблон лица этой попытки больше не используется.
  const policyLost = session.detail !== null && !policyKnown;
  useEffect(() => {
    if (policyLost) releaseAttemptTemplate(sessionId);
  }, [policyLost, sessionId]);

  const steps: ExamStep[] = [
    "consent",
    "systemCheck",
    // HYBRID_IDENTITY требует проверки личности независимо от настроек экзамена (ADR-013).
    ...(exam.requires_identity_check || session.policy?.profile === "HYBRID_IDENTITY" ? (["identity"] as ExamStep[]) : []),
    "ready",
    "inProgress",
  ];
  const step = stepFor(session.status, consented);

  const onLifecycle = async (lifecycle: LifecycleResponse) => {
    if (lifecycle.identity_decision) setIdentityDecision(lifecycle.identity_decision);
    setRefreshing(true);
    session.applyLifecycle(lifecycle);
    await session.reload();
    setRefreshing(false);
  };

  const onSystemCheck = (result: SystemCheckResult) => {
    setSystemCheck(result);
    rememberSystemCheck(sessionId, result);
  };

  const detail = session.detail;
  const extraMinutes = detail?.extra_time_minutes ?? assignment.extra_time_minutes ?? 0;
  const subtitle = examSubtitle(t, i18n.language, exam, extraMinutes, detail?.exam.question_count);

  // Политика неизвестна или потеряна: устройства закрыты, студенту предлагается восстановление.
  // Итог завершённой попытки виден и без неё.
  if (detail && !policyKnown && !finished) {
    return (
      <main className="student-flow">
        <StudentHeader title={exam.title} onBack={running ? undefined : onExit} />
        <div className="student-status-layout">
          <Alert tone="warning">
            <b>{t("processingPolicy.lostTitle")}</b> {t("processingPolicy.lost")}
          </Alert>
          <button type="button" className="primary" onClick={() => void session.reload()}>
            {t("processingPolicy.retry")}
          </button>
        </div>
      </main>
    );
  }

  if (detail && step === "inProgress") {
    if (refreshing) {
      return (
        <div className="student-flow">
          <StudentHeader title={exam.title} subtitle={subtitle} showUser={false} />
          <p className="loading student-loading" role="status">
            {t("common.loading")}
          </p>
        </div>
      );
    }
    return <ExamRunner sessionId={sessionId} detail={detail} session={session} proctoring={proctoring} />;
  }

  const questionCount = detail?.exam.question_count;
  const stepDetails: Partial<Record<ExamStep, string | null>> = {
    systemCheck: step !== "consent" && step !== "systemCheck" ? systemCheckSummary(t, systemCheck, exam) : null,
    identity:
      identityDecision === "MATCH"
        ? t("student.face.result.matchTitle")
        : identityDecision === "MANUAL_REVIEW"
          ? t("student.face.result.reviewTitle")
          : null,
    inProgress: questionCount
      ? t("student.stepper.examDetail", { minutes: exam.duration_minutes + extraMinutes, count: questionCount })
      : t("student.header.duration", { count: exam.duration_minutes + extraMinutes }),
  };

  return (
    <div className="student-flow">
      <StudentHeader title={exam.title} subtitle={subtitle} onBack={running ? undefined : onExit} />
      {!detail ? (
        <div className="student-status-layout">
          {session.loading ? (
            <p className="loading" role="status">
              {t("common.loading")}
            </p>
          ) : (
            <Alert tone="error">
              {describeError(session.error, t)}{" "}
              <button type="button" className="link" onClick={() => void session.reload()}>
                {t("common.retry")}
              </button>
            </Alert>
          )}
        </div>
      ) : step === "result" ? (
        <div className="student-status-layout">
          <ResultView session={detail} status={session.status} onExit={onExit} onOpenResults={onOpenResults} />
        </div>
      ) : (
        <div className="precheck-layout">
          <StepIndicator steps={steps} current={step} details={stepDetails} />
          <div className="precheck-main">
            {step === "consent" && <ConsentStep sessionId={sessionId} exam={exam} liveView={session.policy?.profile === "SERVER_ASSISTED"} onDone={() => setConsented(true)} />}
            {step === "systemCheck" && (
              <SystemCheckStep sessionId={sessionId} exam={exam} onResult={onSystemCheck} onDone={(lifecycle) => void onLifecycle(lifecycle)} />
            )}
            {step === "identity" && session.policy?.profile === "LOCAL_ONLY" && (
              <LocalIdentityStep
                sessionId={sessionId}
                owner={detail.student_id}
                onDone={(lifecycle) => void onLifecycle(lifecycle)}
                onVerified={() => void session.reload()}
              />
            )}
            {step === "identity" && session.policy?.profile === "HYBRID_IDENTITY" && (
              <HybridIdentityStep
                sessionId={sessionId}
                maxBytes={attemptLimits(detail.exam).identity_check_max_bytes}
                continuity={exam.requires_camera}
                expired={admissionExpired}
                onVerified={(byServer) => {
                  if (byServer) setIdentityDecision("MATCH");
                  void session.reload();
                }}
              />
            )}
            {step === "identity" && session.policy?.profile === "SERVER_ASSISTED" && (
              <IdentityCheckStep
                sessionId={sessionId}
                maxBytes={attemptLimits(detail.exam).identity_check_max_bytes}
                onDone={(lifecycle) => void onLifecycle(lifecycle)}
                onVerified={() => void session.reload()}
              />
            )}
            {step === "ready" && (
              <ReadyStep
                sessionId={sessionId}
                exam={exam}
                extraMinutes={detail.extra_time_minutes ?? 0}
                questionCount={detail.exam.question_count}
                proctoring={proctoring}
                onStarted={(lifecycle) => void onLifecycle(lifecycle)}
                onAdmissionExpired={() => {
                  // Прежнее подтверждение больше не действует, и шаблон из него тоже.
                  releaseAttemptTemplate(sessionId);
                  setIdentityDecision(null);
                  setAdmissionExpired(true);
                }}
              >
                <ProctoringStatusBar proctoring={proctoring} online={session.online} socketStatus={session.socketStatus} />
                <ExamRulesSummary detail={detail} flat />
              </ReadyStep>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
