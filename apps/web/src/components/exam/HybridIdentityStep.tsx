import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, isAbortError } from "../../api";
import { describeError } from "../../lib/errors";
import {
  challengeStale,
  needsStaff,
  requestHybridChallenge,
  submitHybridProbe,
  type HybridChallenge,
  type HybridVerdict,
} from "../../lib/hybridIdentity";
import type { StudentIdentityStatus } from "../../lib/types/proctoring";
import { holdAttemptTemplate } from "../../proctoring/identity/attemptTemplate";
import { collectCrops } from "../../proctoring/identity/localCheck";
import { TEMPLATE_FRAMES } from "../../proctoring/identity/service";
import { requestSignal } from "../../proctoring/net";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { FaceResult } from "./FaceResult";
import { LocalFaceCamera, type LocalFaceCameraHandle } from "./LocalFaceCamera";
import "../../styles/student.css";

interface HybridIdentityStepProps {
  sessionId: string;
  maxBytes: number;
  /** Экзамен идёт с камерой: из кадров проверки строится опорный шаблон на устройстве. */
  continuity: boolean;
  /** Прежний допуск истёк до начала экзамена: студент видит, почему шаг открылся снова. */
  expired: boolean;
  /** Личность подтверждена сервером или сотрудником: состояние попытки изменилось. */
  onVerified: (byServer: boolean) => void;
}

const STATUS_POLL_MS = 10_000;

/**
 * Шаг проверки личности попытки HYBRID_IDENTITY (ADR-013, HYB-04). До нажатия студента камера
 * закрыта и ничего не отправляется. Сначала сервер сообщает, возможна ли проверка; только тогда
 * включается камера, и по второму нажатию уходит один снимок. Очное подтверждение сотрудником
 * доступно всегда: шаг узнаёт о нём опросом состояния (WebSocket до старта не открыт).
 */
export function HybridIdentityStep({ sessionId, maxBytes, continuity, expired, onVerified }: HybridIdentityStepProps) {
  const { t } = useTranslation();
  const mounted = useMountedRef();
  const camera = useRef<LocalFaceCameraHandle>(null);
  const lifetime = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState<"intro" | "camera" | "staff">("intro");
  const [challenge, setChallenge] = useState<HybridChallenge | null>(null);
  const [verdict, setVerdict] = useState<HybridVerdict | null>(null);
  const [notice, setNotice] = useState<"quality" | "stale" | null>(null);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  /** Проба в пути: переход на следующий шаг ждёт ответа, иначе опорный шаблон потеряется. */
  const sending = useRef(false);
  const verifiedRef = useRef(onVerified);
  verifiedRef.current = onVerified;

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const poll = async () => {
      if (sending.current) return;
      try {
        const state = await api<StudentIdentityStatus>(`/me/sessions/${sessionId}/identity-status`, {
          signal: requestSignal(undefined, controller.signal),
        });
        if (!controller.signal.aborted && !sending.current && state.session_status && state.session_status !== "IDENTITY_CHECK") verifiedRef.current(false);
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

  const handOver = () => {
    camera.current?.stop();
    setPhase("staff");
  };

  /** Общая обработка отказов: сотрудник, новый challenge или сообщение об ошибке. */
  const fail = (cause: unknown) => {
    if (!mounted.current || isAbortError(cause)) return;
    if (needsStaff(cause)) handOver();
    else if (challengeStale(cause)) {
      setChallenge(null);
      setNotice("stale");
    } else {
      setChallenge(null);
      setError(cause);
    }
  };

  const begin = async () => {
    setBusy(true);
    setError(null);
    try {
      const issued = await requestHybridChallenge(sessionId);
      if (!mounted.current) return;
      setChallenge(issued);
      setPhase("camera");
    } catch (cause) {
      fail(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const send = async () => {
    const handle = camera.current;
    const signal = lifetime.current?.signal;
    if (!handle || !signal) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    setVerdict(null);
    let crops: ArrayBuffer[] = [];
    try {
      // Кадры шаблона остаются на устройстве; на сервер уходит только снимок ниже.
      const frames = handle.detectorAvailable() ? (continuity ? TEMPLATE_FRAMES : 1) : 0;
      crops = await collectCrops(handle.nextCrop, frames);
      if (!mounted.current) return;
      const probe = crops.length === frames ? await handle.snapshot() : null;
      if (!mounted.current) return;
      if (!probe || probe.size > maxBytes) {
        setNotice("quality");
        return;
      }
      const issued = challenge && Date.parse(challenge.expires_at) - Date.now() > 0 ? challenge : await requestHybridChallenge(sessionId);
      // Challenge одноразовый: следующая проба запросит новый.
      setChallenge(null);
      const result = await submitHybridProbe(sessionId, issued.challenge, probe, signal);
      if (!mounted.current) return;
      setVerdict(result);
      if (result.outcome === "VERIFIED") {
        handle.stop();
        // Шаблон — из тех же кадров, что подтвердил сервер; воркер затирает переданные кадры.
        if (continuity && crops.length === TEMPLATE_FRAMES) {
          holdAttemptTemplate(sessionId, crops);
          crops = [];
        }
        verifiedRef.current(true);
      } else if (result.outcome !== "RETRY" || result.attempts_left < 1) handOver();
    } catch (cause) {
      fail(cause);
    } finally {
      sending.current = false;
      crops.forEach((crop) => new Uint8Array(crop).fill(0));
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="student-card step-card identity-step face-capture" aria-labelledby="identity-hybrid">
      <div className="student-card-head">
        <div>
          <h2 id="identity-hybrid">{t("exam.identity.title")}</h2>
          <p>{t("localIdentity.hybrid.intro")}</p>
        </div>
        <span className="badge ai">
          <Icon name="shieldCheck" size={14} strokeWidth={2} />
          {t("localIdentity.hybrid.badge")}
        </span>
      </div>
      {expired && verdict === null && <Alert tone="warning">{t("localIdentity.hybrid.expired")}</Alert>}
      {phase !== "staff" && (
        <Alert tone="info">
          <b>{t("localIdentity.hybrid.probeTitle")}</b> {t("localIdentity.hybrid.probeText")}
        </Alert>
      )}
      {phase === "intro" && (
        <div className="step-actions">
          <button type="button" className="btn btn-primary btn-lg" data-testid="hybrid-identity-begin" onClick={() => void begin()} disabled={busy}>
            {busy ? t("localIdentity.hybrid.preparing") : t("localIdentity.hybrid.begin")}
          </button>
        </div>
      )}
      {phase === "camera" && (
        <LocalFaceCamera ref={camera} onLive={setLive}>
          {live && verdict?.outcome !== "VERIFIED" && (
            <button type="button" className="btn btn-primary btn-lg" data-testid="hybrid-identity-send" onClick={() => void send()} disabled={busy}>
              {busy ? t("localIdentity.hybrid.sending") : t("localIdentity.hybrid.send")}
            </button>
          )}
        </LocalFaceCamera>
      )}
      {verdict?.outcome === "VERIFIED" && (
        <FaceResult tone="ok" title={t("student.face.result.matchTitle")} text={t("localIdentity.hybrid.verified")} />
      )}
      {phase === "camera" && verdict?.outcome === "RETRY" && (
        <FaceResult tone="warn" title={t("localIdentity.hybrid.retryTitle")} text={t("localIdentity.hybrid.retryText", { count: verdict.attempts_left })} />
      )}
      {notice && <Alert tone="info">{t(`localIdentity.hybrid.${notice}`)}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {phase === "staff" && <Alert tone="info">{t("localIdentity.hybrid.manual")}</Alert>}
      <FaceResult tone="info" title={t("localIdentity.hybrid.staffTitle")} text={t("localIdentity.hybrid.staffText")} />
      {phase === "staff" && (
        <p className="muted small-text" role="status">
          {t("localIdentity.hybrid.waiting")}
        </p>
      )}
      <p className="muted small-text">{t("localIdentity.hybrid.note")}</p>
    </section>
  );
}
