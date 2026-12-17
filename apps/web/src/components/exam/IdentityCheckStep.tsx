import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { API_BASE, api, apiFetch, toApiError } from "../../api";
import type { IdentityDecision, LifecycleResponse } from "../../lib/types";
import { IDENTITY_CHECK_MAX_BYTES } from "../../lib/types/delivery";
import type { StudentIdentityStatus } from "../../lib/types/proctoring";
import { requestSignal } from "../../proctoring/net";
import { FaceCapture, type FaceSnapshot } from "./FaceCapture";
import { FaceResult } from "./FaceResult";

interface IdentityCheckStepProps {
  sessionId: string;
  onDone: (lifecycle: LifecycleResponse) => void;
  /** «recapture» — повторная съёмка во время экзамена после решения проверяющего. */
  mode?: "initial" | "recapture";
  /** Предел размера снимка от сервера (`exam.limits.identity_check_max_bytes`). */
  maxBytes?: number;
  /** Проверяющий подтвердил личность вручную после несовпадения: состояние сессии изменилось. */
  onVerified?: () => void;
}

const STATUS_POLL_MS = 10_000;
/** How long the confirmed result stays on screen before the next step opens by itself. */
const RESULT_PAUSE_MS = 2_500;

/**
 * Снимок для проверки личности. Сервер сравнивает его с эталоном, снятым при первом входе:
 * совпадение — можно начинать; несовпадение — переснять или дождаться решения проверяющего.
 */
export function IdentityCheckStep({ sessionId, onDone, mode = "initial", maxBytes = IDENTITY_CHECK_MAX_BYTES, onVerified }: IdentityCheckStepProps) {
  const { t } = useTranslation();
  const [mismatches, setMismatches] = useState(0);
  const [accepted, setAccepted] = useState<{ decision: IdentityDecision; lifecycle: LifecycleResponse } | null>(null);
  const verifiedRef = useRef(onVerified);
  verifiedRef.current = onVerified;
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  const finished = useRef(false);

  const proceed = useCallback((lifecycle: LifecycleResponse) => {
    if (finished.current) return;
    finished.current = true;
    doneRef.current(lifecycle);
  }, []);

  // The accepted result is shown for a moment, then the next step opens (or at once on «Continue»).
  useEffect(() => {
    if (!accepted) return;
    const timer = setTimeout(() => proceed(accepted.lifecycle), RESULT_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [accepted, proceed]);

  // После несовпадения проверяющий может подтвердить личность вручную: WebSocket до старта
  // экзамена не открыт, поэтому состояние опрашивается.
  useEffect(() => {
    if (mismatches === 0) return;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const state = await api<StudentIdentityStatus>(`/me/sessions/${sessionId}/identity-status`, {
          signal: requestSignal(undefined, controller.signal),
        });
        if (!controller.signal.aborted && state.session_status && state.session_status !== "IDENTITY_CHECK") verifiedRef.current?.();
      } catch {
        /* следующая попытка — по таймеру */
      }
    };
    const timer = setInterval(() => void poll(), STATUS_POLL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [mismatches, sessionId]);

  const submit = async (snapshot: FaceSnapshot): Promise<boolean> => {
    const response = await apiFetch(`${API_BASE}/sessions/${sessionId}/identity-check`, {
      method: "PUT",
      headers: { "Content-Type": "image/jpeg", "X-Content-Sha256": snapshot.digest, "X-Identity-Details": snapshot.details },
      body: snapshot.blob,
      signal: requestSignal(60_000),
    });
    if (!response.ok) throw await toApiError(response);
    const lifecycle = (await response.json()) as LifecycleResponse;
    if (mode === "initial" && lifecycle.identity_decision === "MISMATCH") {
      setMismatches((count) => count + 1);
      return false;
    }
    if (mode === "initial" && lifecycle.identity_decision) {
      setAccepted({ decision: lifecycle.identity_decision, lifecycle });
      return true;
    }
    onDone(lifecycle);
    return true;
  };

  const result = accepted ? (
    <FaceResult
      tone={accepted.decision === "MATCH" ? "ok" : "info"}
      title={accepted.decision === "MATCH" ? t("student.face.result.matchTitle") : t("student.face.result.reviewTitle")}
      text={`${accepted.decision === "MATCH" ? t("student.face.result.matchText") : t("student.face.result.reviewText")} ${t("student.face.result.next")}`}
      action={
        <button type="button" className="btn btn-primary" onClick={() => proceed(accepted.lifecycle)}>
          {t("student.face.result.continue")}
        </button>
      }
    />
  ) : mismatches > 0 ? (
    <FaceResult tone="warn" title={t("proctoring.identity.mismatchTitle")} text={t("proctoring.identity.mismatchText")} />
  ) : null;

  return (
    <FaceCapture
      headingId={`identity-${mode}`}
      title={mode === "recapture" ? t("proctoring.recapture.title") : t("exam.identity.title")}
      intro={mode === "recapture" ? t("proctoring.recapture.intro") : t("proctoring.identity.intro")}
      maxBytes={maxBytes}
      onSubmit={submit}
      result={result}
      completed={accepted !== null}
    />
  );
}
