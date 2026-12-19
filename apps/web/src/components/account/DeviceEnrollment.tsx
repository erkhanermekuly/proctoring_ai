import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { isAbortError } from "../../api";
import {
  forgetDeviceEnrollment,
  loadDeviceState,
  registerDevice,
  type DeviceEnrollmentCreated,
  type DeviceState,
} from "../../lib/deviceEnrollment";
import { describeError } from "../../lib/errors";
import { formatDate, formatTime } from "../../lib/format";
import { collectCrops } from "../../proctoring/identity/localCheck";
import { TEMPLATE_FRAMES } from "../../proctoring/identity/service";
import { deleteTemplate } from "../../proctoring/identity/templateStore";
import { useLocalIdentity } from "../../proctoring/identity/useLocalIdentity";
import { Alert } from "../Alert";
import { LocalFaceCamera, type LocalFaceCameraHandle } from "../exam/LocalFaceCamera";
import { useMountedRef } from "./useMountedRef";

interface DeviceEnrollmentProps {
  /** Учётная запись студента — владелец локального шаблона. */
  owner: string;
  /** Сотрудник подтвердил регистрацию: устройство готово к локальной проверке. */
  onReady?: () => void;
}

const PENDING_POLL_MS = 5_000;
const DAY_MS = 86_400_000;
type Problem = "FRAMES" | "INCONSISTENT" | "UNAVAILABLE";

/**
 * Очная регистрация устройства (план, P0-04). Шаблон лица считается и шифруется на устройстве;
 * сервер получает только открытый ключ устройства. Регистрация действует после того, как
 * сотрудник очно сверит документ студента и введёт одноразовый код.
 */
export function DeviceEnrollment({ owner, onReady }: DeviceEnrollmentProps) {
  const { t, i18n } = useTranslation();
  const consentId = useId();
  const titleId = useId();
  const mounted = useMountedRef();
  const identity = useLocalIdentity();
  const camera = useRef<LocalFaceCameraHandle>(null);
  const [state, setState] = useState<DeviceState | null>(null);
  const [ttlDays, setTtlDays] = useState(180);
  const [created, setCreated] = useState<DeviceEnrollmentCreated | null>(null);
  const [consent, setConsent] = useState(false);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [error, setError] = useState<unknown>(null);
  const readyRef = useRef(onReady);
  readyRef.current = onReady;
  const announced = useRef(false);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const loaded = await loadDeviceState(owner, signal);
        if (!mounted.current || signal?.aborted) return;
        setState(loaded.state);
        setTtlDays(loaded.ttlDays);
        setError(null);
        if (loaded.state.kind === "READY" && !announced.current) {
          announced.current = true;
          readyRef.current?.();
        }
      } catch (cause) {
        if (!isAbortError(cause) && mounted.current) setError(cause);
      }
    },
    [owner, mounted],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // Регистрация ждёт сотрудника: статус опрашивается, пока код не подтверждён.
  const pending = state?.kind === "PENDING";
  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    const timer = setInterval(() => void load(controller.signal), PENDING_POLL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [pending, load]);

  const enroll = async () => {
    const handle = camera.current;
    if (!handle) return;
    setBusy(true);
    setProblem(null);
    setError(null);
    try {
      const crops = await collectCrops(handle.nextCrop, TEMPLATE_FRAMES);
      if (crops.length < TEMPLATE_FRAMES) {
        setProblem("FRAMES");
        return;
      }
      const result = await identity().enroll(owner, crops, ttlDays * DAY_MS);
      if (!result.ok) {
        setProblem(result.reason === "INCONSISTENT" ? "INCONSISTENT" : result.reason === "UNUSABLE" ? "FRAMES" : "UNAVAILABLE");
        return;
      }
      const registered = await registerDevice(owner);
      if (!mounted.current) return;
      handle.stop();
      announced.current = false;
      setCreated(registered);
      await load();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const forget = async () => {
    if (!state || state.kind === "NONE") return;
    setBusy(true);
    setError(null);
    try {
      await forgetDeviceEnrollment(state.enrollment.id);
      await deleteTemplate(owner);
      if (!mounted.current) return;
      setCreated(null);
      announced.current = false;
      await load();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const canEnroll = state !== null && state.kind !== "READY" && !(state.kind === "PENDING" && created !== null);
  const code = state?.kind === "PENDING" && created?.id === state.enrollment.id ? created : null;

  return (
    <section className="content-card device-enrollment" aria-labelledby={titleId}>
      <h3 id={titleId}>{t("localIdentity.device.title")}</h3>
      <p className="muted">{t("localIdentity.device.intro")}</p>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {state === null && error === null && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {state?.kind === "READY" && (
        <Alert tone="success">
          {t("localIdentity.device.ready", {
            date: state.enrollment.expires_at ? formatDate(state.enrollment.expires_at, i18n.language) : t("common.empty"),
          })}
        </Alert>
      )}
      {code && (
        <div className="enroll-code" role="status">
          <span>{t("localIdentity.device.codeLabel")}</span>
          <b className="mono" data-testid="device-enrollment-code">
            {code.code}
          </b>
          <p className="muted small-text">{t("localIdentity.device.codeHint", { time: formatTime(code.code_expires_at, i18n.language) })}</p>
        </div>
      )}
      {state?.kind === "PENDING" && !code && <Alert tone="info">{t("localIdentity.device.pending")}</Alert>}
      {state?.kind === "STALE" && <Alert tone="warning">{t("localIdentity.device.stale")}</Alert>}
      {state?.kind === "NONE" && <p>{t("localIdentity.device.none")}</p>}
      {canEnroll && (
        <>
          <label className="choice consent-choice" htmlFor={consentId}>
            <input id={consentId} type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
            <span>{t("localIdentity.device.consent")}</span>
          </label>
          {problem && <Alert tone="warning">{t(`localIdentity.device.problem.${problem}`)}</Alert>}
          <LocalFaceCamera ref={camera} onLive={setLive}>
            {live && (
              <button
                type="button"
                className="btn btn-primary btn-lg"
                data-testid="device-enrollment-start"
                onClick={() => void enroll()}
                disabled={busy || !consent}
              >
                {busy ? t("localIdentity.device.enrolling") : t("localIdentity.device.enroll")}
              </button>
            )}
          </LocalFaceCamera>
        </>
      )}
      {state && state.kind !== "NONE" && (
        <p className="device-enrollment-forget">
          <button type="button" className="link" onClick={() => void forget()} disabled={busy}>
            {t("localIdentity.device.forget")}
          </button>
        </p>
      )}
      <p className="muted small-text">{t("localIdentity.device.note")}</p>
    </section>
  );
}
