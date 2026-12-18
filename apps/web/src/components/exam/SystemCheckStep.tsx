import { CameraHelp } from "../../studies/ProctorAssist";
import { useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { describeError } from "../../lib/errors";
import { runDeviceCheck, type SystemCheckResult } from "../../lib/examCore";
import { requestSignal } from "../../proctoring/net";
import type { ExamSummary, LifecycleResponse } from "../../lib/types";
import { Alert } from "../Alert";
import { Icon, type IconName } from "../Icon";

interface SystemCheckStepProps {
  sessionId: string;
  exam: ExamSummary;
  onDone: (lifecycle: LifecycleResponse) => void;
  /** The latest local check result (shown in the stepper). */
  onResult?: (result: SystemCheckResult) => void;
}

type RowState = "idle" | "checking" | "ok" | "failed" | "skipped";

interface Row {
  key: "camera" | "microphone" | "screen" | "browser" | "network" | "performance";
  required: boolean;
  state: RowState;
}

const ROW_ICONS: Record<Row["key"], IconName> = {
  camera: "camera",
  microphone: "mic",
  screen: "screen",
  browser: "browser",
  network: "wifi",
  performance: "cpu",
};
const STATE_ICONS: Partial<Record<RowState, IconName>> = { ok: "check", failed: "warning", skipped: "more" };

function rowsFromResult(result: SystemCheckResult | null, exam: ExamSummary, checking: boolean): Row[] {
  const state = (required: boolean, ok: boolean | undefined): RowState => {
    if (!required) return "skipped";
    if (checking) return "checking";
    if (result === null || ok === undefined) return "idle";
    return ok ? "ok" : "failed";
  };
  return [
    { key: "camera", required: exam.requires_camera, state: state(exam.requires_camera, result?.camera) },
    { key: "microphone", required: exam.requires_microphone, state: state(exam.requires_microphone, result?.microphone) },
    { key: "screen", required: exam.requires_screen_share, state: state(exam.requires_screen_share, result?.screen_share) },
    { key: "browser", required: true, state: state(true, result?.browser_supported) },
    { key: "network", required: true, state: state(true, result?.network_ok) },
    { key: "performance", required: true, state: state(true, result?.performance_ok) },
  ];
}

/** Measured values of a row (latency, cores, selected surface) — only what the check really returned. */
function measured(t: TFunction, key: Row["key"], result: SystemCheckResult | null): string | null {
  if (!result) return null;
  const details = result.details;
  if (key === "network" && typeof details.latency_ms === "number") return t("student.check.latency", { ms: details.latency_ms });
  if (key === "performance" && typeof details.hardware_concurrency === "number") return t("student.check.cores", { count: details.hardware_concurrency });
  if (key === "screen" && details.display_surface) return t(`student.check.surface.${details.display_surface}`, { defaultValue: details.display_surface });
  if (key === "camera" && typeof details.camera_brightness === "number") {
    return result.camera ? t("student.check.cameraSeen") : t("student.check.cameraDark");
  }
  if (key === "microphone" && typeof details.microphone_level === "number") {
    return result.microphone ? t("student.check.micHeard") : t("student.check.micSilent");
  }
  return null;
}

export function SystemCheckStep({ sessionId, exam, onDone, onResult }: SystemCheckStepProps) {
  const { t } = useTranslation();
  const [result, setResult] = useState<SystemCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [rejected, setRejected] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const rows = rowsFromResult(result, exam, checking);
  const passed = Boolean(result) && rows.every((row) => row.state === "ok" || row.state === "skipped");

  const run = async () => {
    setChecking(true);
    setError(null);
    setRejected(false);
    try {
      const outcome = await runDeviceCheck({
        requiresCamera: exam.requires_camera,
        requiresMicrophone: exam.requires_microphone,
        requiresScreenShare: exam.requires_screen_share,
      });
      if (mounted.current) setResult(outcome);
      onResult?.(outcome);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setChecking(false);
    }
  };

  const send = async () => {
    if (!result) return;
    setSending(true);
    setError(null);
    try {
      const lifecycle = await api<LifecycleResponse>(`/sessions/${sessionId}/system-check`, {
        method: "POST",
        body: JSON.stringify(result),
        signal: requestSignal(),
      });
      if (lifecycle.status === "SYSTEM_CHECK" || lifecycle.status === "CREATED") {
        if (mounted.current) setRejected(true);
        return;
      }
      onDone(lifecycle);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setSending(false);
    }
  };

  const errors = result?.details.errors ?? [];
  const stateText = (state: RowState) =>
    state === "ok"
      ? t("exam.systemCheck.stateOk")
      : state === "failed"
        ? t("exam.systemCheck.stateFailed")
        : state === "checking"
          ? t("exam.systemCheck.stateChecking")
          : state === "skipped"
            ? t("exam.systemCheck.stateSkipped")
            : t("student.check.notRun");
  return (
    <section className="student-card step-card" aria-labelledby="system-check-title">
      <div className="student-card-head">
        <div>
          <h2 id="system-check-title">{t("exam.systemCheck.title")}</h2>
          <p>{t("exam.systemCheck.intro")}</p>
        </div>
      </div>
      <ul className="check-list student-checks">
        {rows.map((row) => {
          const value = row.state === "ok" || row.state === "failed" ? measured(t, row.key, result) : null;
          const stateIcon = STATE_ICONS[row.state];
          return (
            <li key={row.key} data-state={row.state}>
              <span className="check-icon" aria-hidden="true">
                <Icon name={ROW_ICONS[row.key]} size={20} />
              </span>
              <div className="grow">
                <b>{t(`exam.systemCheck.${row.key}`)}</b>
                <small>
                  {t(`exam.systemCheck.${row.key}Hint`)}
                  {value && <span className="check-value">{value}</span>}
                </small>
              </div>
              <span className="check-state">
                {row.state === "checking" ? <span className="spinner" aria-hidden="true" /> : stateIcon && <Icon name={stateIcon} size={16} strokeWidth={2.4} />}
                {stateText(row.state)}
              </span>
            </li>
          );
        })}
      </ul>
      {(import.meta.env.VITE_DEV_INSTANCE === "true" || import.meta.env.VITE_STUDY_RELEASE === "true") && result && !result.camera && exam.requires_camera && !checking && (
        <CameraHelp key={sessionId} sessionId={sessionId} dark={typeof result.details.camera_brightness === "number"} />
      )}
      {result && !passed && (
        <Alert tone="warning">
          {t("exam.systemCheck.failedHint")}
          {errors.length > 0 && (
            <ul className="check-errors">
              {errors.map((item) => (
                <li key={`${item.check}-${item.code}`}>
                  {t("proctoring.systemCheck.errorItem", {
                    check: t(`proctoring.systemCheck.check.${item.check}`, { defaultValue: item.check }),
                    message: t(`proctoring.systemCheck.error.${item.code.startsWith("HTTP_") ? "HTTP" : item.code}`, {
                      defaultValue: t("proctoring.systemCheck.error.UNKNOWN"),
                    }),
                  })}
                </li>
              ))}
            </ul>
          )}
        </Alert>
      )}
      {rejected && <Alert tone="error">{t("exam.systemCheck.serverRejected")}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="student-card-footer">
        <button type="button" className={passed ? "secondary large" : "btn btn-primary btn-lg"} onClick={() => void run()} disabled={checking || sending}>
          {checking ? t("exam.systemCheck.stateChecking") : result ? t("exam.systemCheck.rerun") : t("exam.systemCheck.run")}
        </button>
        {passed && (
          <button type="button" className="btn btn-primary btn-lg" onClick={() => void send()} disabled={sending || checking}>
            {sending ? t("exam.systemCheck.sending") : t("exam.systemCheck.continue")}
            <Icon name="chevronRight" size={18} />
          </button>
        )}
      </div>
    </section>
  );
}
