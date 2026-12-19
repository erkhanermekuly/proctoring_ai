import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, isAbortError } from "../../api";
import { confirmLocalIdentity, loadDeviceState, type DeviceState } from "../../lib/deviceEnrollment";
import { describeError } from "../../lib/errors";
import type { LifecycleResponse } from "../../lib/types";
import type { StudentIdentityStatus } from "../../lib/types/proctoring";
import { LOCAL_CHECK_FRAMES, runLocalCheck, type LocalCheckOutcome } from "../../proctoring/identity/localCheck";
import { useLocalIdentity } from "../../proctoring/identity/useLocalIdentity";
import { requestSignal } from "../../proctoring/net";
import { DeviceEnrollment } from "../account/DeviceEnrollment";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { FaceResult } from "./FaceResult";
import { LocalFaceCamera, type LocalFaceCameraHandle } from "./LocalFaceCamera";
import "../../styles/student.css";

interface LocalIdentityStepProps {
  sessionId: string;
  /** Учётная запись студента — владелец локального шаблона лица. */
  owner: string;
  onDone: (lifecycle: LifecycleResponse) => void;
  /** Сотрудник подтвердил личность очно: состояние попытки изменилось. */
  onVerified: () => void;
}

const STATUS_POLL_MS = 10_000;

/**
 * Проверка личности для LOCAL_ONLY (план, P0-04/P0-05). Лицо сравнивается с защищённым
 * шаблоном на устройстве; серверу уходит только подпись ключа устройства, зарегистрированного
 * очно. Без доверенного шаблона действует утверждённая альтернатива: сотрудник подтверждает
 * личность по документу, и экзамен продолжается сам.
 */
export function LocalIdentityStep({ sessionId, owner, onDone, onVerified }: LocalIdentityStepProps) {
  const { t } = useTranslation();
  const mounted = useMountedRef();
  const identity = useLocalIdentity();
  const camera = useRef<LocalFaceCameraHandle>(null);
  const [device, setDevice] = useState<DeviceState | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [outcome, setOutcome] = useState<LocalCheckOutcome | null>(null);
  const [error, setError] = useState<unknown>(null);
  const verifiedRef = useRef(onVerified);
  verifiedRef.current = onVerified;

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const loaded = await loadDeviceState(owner, signal);
        if (!mounted.current || signal?.aborted) return;
        setDevice(loaded.state);
        setLoadError(null);
      } catch (cause) {
        if (!isAbortError(cause) && mounted.current) setLoadError(cause);
      }
    },
    [owner, mounted],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // Очное подтверждение сотрудником: WebSocket до старта экзамена не открыт — состояние опрашивается.
  useEffect(() => {
    const controller = new AbortController();
    const poll = async () => {
      try {
        const state = await api<StudentIdentityStatus>(`/me/sessions/${sessionId}/identity-status`, {
          signal: requestSignal(undefined, controller.signal),
        });
        if (!controller.signal.aborted && state.session_status && state.session_status !== "IDENTITY_CHECK") verifiedRef.current();
      } catch {
        /* следующая попытка — по таймеру */
      }
    };
    const timer = setInterval(() => void poll(), STATUS_POLL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [sessionId]);

  const check = async () => {
    const handle = camera.current;
    if (!handle || device?.kind !== "READY") return;
    setBusy(true);
    setOutcome(null);
    setError(null);
    setProgress(0);
    try {
      const result = await runLocalCheck({
        nextCrop: handle.nextCrop,
        verify: (crop) => identity().verify(owner, crop),
        onProgress: (matched) => mounted.current && setProgress(matched),
      });
      if (!mounted.current) return;
      setOutcome(result);
      if (result !== "MATCH") return;
      const lifecycle = await confirmLocalIdentity(sessionId, device.enrollment.id);
      if (!mounted.current) return;
      handle.stop();
      onDone(lifecycle);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const ready = device?.kind === "READY";
  return (
    <section className="student-card step-card identity-step face-capture" aria-labelledby="identity-local">
      <div className="student-card-head">
        <div>
          <h2 id="identity-local">{t("exam.identity.title")}</h2>
          <p>{t("localIdentity.step.intro")}</p>
        </div>
        <span className="badge ai">
          <Icon name="shieldCheck" size={14} strokeWidth={2} />
          {t("localIdentity.step.badge")}
        </span>
      </div>
      {loadError !== null && <Alert tone="error">{describeError(loadError, t)}</Alert>}
      {device === null && loadError === null && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {ready && (
        <>
          <LocalFaceCamera ref={camera} onLive={setLive}>
            {live && (
              <button type="button" className="btn btn-primary btn-lg" data-testid="local-identity-check" onClick={() => void check()} disabled={busy}>
                {busy ? t("localIdentity.step.checking", { done: progress, total: LOCAL_CHECK_FRAMES }) : t("localIdentity.step.check")}
              </button>
            )}
          </LocalFaceCamera>
          {outcome === "MATCH" && (
            <FaceResult tone="ok" title={t("student.face.result.matchTitle")} text={t("localIdentity.step.matchText")} />
          )}
          {outcome === "MISMATCH" && (
            <FaceResult tone="warn" title={t("proctoring.identity.mismatchTitle")} text={t("localIdentity.step.mismatchText")} />
          )}
          {outcome === "UNUSABLE" && <Alert tone="info">{t("localIdentity.step.unusable")}</Alert>}
          {(outcome === "NO_TEMPLATE" || outcome === "UNAVAILABLE") && <Alert tone="warning">{t("localIdentity.step.unavailable")}</Alert>}
          {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
        </>
      )}
      {device !== null && !ready && <DeviceEnrollment owner={owner} onReady={() => void load()} />}
      <FaceResult tone="info" title={t("localIdentity.step.alternativeTitle")} text={t("localIdentity.step.alternativeText")} />
      <p className="muted small-text">{t("localIdentity.step.note")}</p>
    </section>
  );
}
