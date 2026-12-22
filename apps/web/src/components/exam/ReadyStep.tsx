import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { ApiError, api } from "../../api";
import type { ProctoringApi } from "../../hooks/useProctoring";
import { describeError } from "../../lib/errors";
import { admissionExpired } from "../../lib/hybridIdentity";
import type { ExamSummary, LifecycleResponse } from "../../lib/types";
import { requestSignal } from "../../proctoring/net";
import { Alert } from "../Alert";
import { Icon } from "../Icon";

interface ReadyStepProps {
  sessionId: string;
  exam: ExamSummary;
  /** Дополнительное время студента (приспособление), минуты — из снимка политики попытки. */
  extraMinutes: number;
  /** Number of questions of the attempt (known before the start). */
  questionCount?: number;
  proctoring: ProctoringApi;
  onStarted: (lifecycle: LifecycleResponse) => void;
  /** HYBRID_IDENTITY: срок допуска истёк, личность подтверждается заново. */
  onAdmissionExpired: () => void;
  /** Device states and the rules reminder, shown inside the step card. */
  children?: ReactNode;
}

/**
 * Последний шаг перед стартом. B4: старт невозможен, пока обязательные камера и микрофон не
 * активны (иначе прокторинг выключался бы без следа); при обязательном полноэкранном режиме он
 * включается по нажатию «Начать» (жест пользователя).
 */
export function ReadyStep({ sessionId, exam, extraMinutes, questionCount, proctoring, onStarted, onAdmissionExpired, children }: ReadyStepProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [screenMissing, setScreenMissing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const missing = [
    exam.requires_camera && proctoring.camera !== "active" ? "camera" : null,
    exam.requires_microphone && proctoring.microphone !== "active" ? "microphone" : null,
  ].filter((item): item is "camera" | "microphone" => item !== null);
  const waiting = missing.some((item) => proctoring[item] === "starting");
  const blocked = missing.length > 0;

  const retry = async () => {
    setRetrying(true);
    await proctoring.retryDevices();
    setRetrying(false);
  };

  const start = async () => {
    setBusy(true);
    setError(null);
    setScreenMissing(false);
    try {
      // Each browser prompt needs its own user activation.
      if (exam.requires_screen_share && proctoring.screen !== "active") {
        const ok = await proctoring.acquireScreen();
        if (!ok) setScreenMissing(true);
        return;
      }
      if (proctoring.settings?.require_fullscreen) await proctoring.requestFullscreen();
      const lifecycle = await api<LifecycleResponse>(`/sessions/${sessionId}/start`, { method: "POST", signal: requestSignal() });
      onStarted(lifecycle);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "IDENTITY_CHECK_REQUIRED") {
        // Снимок отклонён проверяющим или срок допуска истёк: вернуться к проверке личности.
        if (admissionExpired(cause)) onAdmissionExpired();
        onStarted({ status: "IDENTITY_CHECK", server_time: new Date().toISOString(), server_deadline: null });
        return;
      }
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="student-card step-card" aria-labelledby="ready-title">
      <div className="student-card-head">
        <div>
          <h2 id="ready-title">{t("exam.ready.title")}</h2>
          <p>{t("exam.ready.intro")}</p>
        </div>
      </div>
      <dl className="student-facts">
        <div>
          <dt>{t("exam.colExam")}</dt>
          <dd>{exam.title}</dd>
        </div>
        <div>
          <dt>{t("exam.colDuration")}</dt>
          <dd>
            {extraMinutes > 0
              ? t("delivery.rules.durationExtra", { base: exam.duration_minutes, extra: extraMinutes, total: exam.duration_minutes + extraMinutes })
              : t("delivery.rules.durationPlain", { minutes: exam.duration_minutes })}
          </dd>
        </div>
        {typeof questionCount === "number" && questionCount > 0 && (
          <div>
            <dt>{t("delivery.rules.questions")}</dt>
            <dd>{questionCount}</dd>
          </div>
        )}
      </dl>
      {children}
      {blocked && (
        <Alert tone={waiting ? "info" : "warning"}>
          {waiting
            ? t("proctoring.ready.devicesStarting")
            : t("proctoring.ready.devicesMissing", { list: missing.map((item) => t(`exam.proctoring.${item}`)).join(", ") })}{" "}
          {!waiting && (
            <button type="button" className="secondary small" data-testid="exam-retry-devices" onClick={() => void retry()} disabled={retrying}>
              {retrying ? t("proctoring.bar.reconnecting") : t("proctoring.ready.retryDevices")}
            </button>
          )}
        </Alert>
      )}
      {screenMissing && <Alert tone="warning">{t("exam.runner.notice.SCREEN_SHARE_REQUIRED")}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="student-card-footer">
        <p className="muted small-text">{proctoring.settings?.require_fullscreen ? t("proctoring.ready.fullscreenNotice") : t("delivery.rules.timerNote")}</p>
        <button type="button" className="btn btn-primary btn-lg" data-testid="exam-start" onClick={() => void start()} disabled={busy || blocked}>
          {busy ? t("exam.ready.starting") : exam.requires_screen_share && proctoring.screen !== "active" ? t("exam.proctoring.shareScreen") : t("exam.ready.start")}
          <Icon name="chevronRight" size={18} />
        </button>
      </div>
    </section>
  );
}
