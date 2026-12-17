import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { ApiError } from "../../api";
import { describeError } from "../../lib/errors";
import { sha256Hex } from "../../lib/sha256";
import type { IdentityCaptureDetails, LivenessResult } from "../../lib/types/proctoring";
import { LIVENESS_CHALLENGE, LivenessChallenge, encodeDetails, type ChallengeState, type FrameSample } from "../../proctoring/liveness";
import { useFaceCheck } from "../../proctoring/useFaceCheck";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { IdentityLiveness } from "./IdentityLiveness";
import "../../styles/student.css";

/** Snapshot ready for upload: JPEG, its SHA-256 and the `X-Identity-Details` header value. */
export interface FaceSnapshot {
  blob: Blob;
  digest: string;
  details: string;
}

interface FaceCaptureProps {
  headingId: string;
  title: string;
  intro: ReactNode;
  maxBytes: number;
  /**
   * Uploads the snapshot. Resolves `true` when the step is finished (the camera stops) or
   * `false` when the student should take another photo (the camera stays on).
   */
  onSubmit: (snapshot: FaceSnapshot) => Promise<boolean>;
  /** Extra content above the buttons (consent, the result of the previous attempt). */
  children?: ReactNode;
  /** Sending is additionally blocked (e.g. consent not given). */
  sendBlocked?: boolean;
  /** What the photo is for: the exam's identity check or the reference photo at first sign-in. */
  purpose?: "identity" | "reference";
  /** Server answer strip under the panels (match / mismatch / manual review). */
  result?: ReactNode;
  /** The photo was accepted: the camera and photo buttons are no longer offered. */
  completed?: boolean;
}

const MAX_ATTEMPTS = 2;
const QUALITY_WAIT_MS = 15_000;

/**
 * Camera, frame quality, active liveness («turn your head») and the snapshot. Shared by the
 * reference photo at first sign-in and the identity check before an exam.
 */
export function FaceCapture({
  headingId,
  title,
  intro,
  maxBytes,
  onSubmit,
  children,
  sendBlocked = false,
  purpose = "identity",
  result,
  completed = false,
}: FaceCaptureProps) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const mounted = useMountedRef();
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [cameraStartedAt, setCameraStartedAt] = useState<number | null>(null);
  const [snapshot, setSnapshot] = useState<{ blob: Blob; url: string; sample: FrameSample | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [cameraError, setCameraError] = useState(false);
  const challenge = useRef(new LivenessChallenge());
  const [challengeState, setChallengeState] = useState<ChallengeState>("idle");
  const [progress, setProgress] = useState<[number, number]>([0, 0]);
  const [attempts, setAttempts] = useState(0);
  const [passedAt, setPassedAt] = useState<number | null>(null);
  const [skipReason, setSkipReason] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const onSample = useCallback((sample: FrameSample, at: number) => {
    const current = challenge.current;
    if (current.state !== "running") return;
    const state = current.observe(sample, at);
    setProgress(current.progress);
    if (state === "passed") {
      setChallengeState("passed");
      setPassedAt(current.elapsed(at));
    } else if (state === "timeout") {
      setChallengeState("timeout");
      setAttempts((value) => value + 1);
    }
  }, []);
  const faceCheck = useFaceCheck(stream, onSample);

  // Таймаут проверки движения — даже если кадры перестали приходить.
  useEffect(() => {
    const timer = setInterval(() => {
      const moment = Date.now();
      setNow(moment);
      const current = challenge.current;
      if (current.state === "running" && current.observe({ faceCount: 0, quality: 0, confidence: 0 }, moment) === "timeout") {
        setChallengeState("timeout");
        setAttempts((value) => value + 1);
      }
    }, 500);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    return () => stream?.getTracks().forEach((track) => track.stop());
  }, [stream]);

  useEffect(() => {
    return () => {
      if (snapshot) URL.revokeObjectURL(snapshot.url);
    };
  }, [snapshot]);

  const startCamera = async () => {
    setCameraError(false);
    try {
      const media = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false });
      // Ушли с экрана, пока браузер спрашивал разрешение: камера не должна остаться включённой.
      if (!mounted.current) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = media;
        await videoRef.current.play().catch(() => undefined);
      }
      setStream(media);
      setCameraStartedAt(Date.now());
    } catch {
      setCameraError(true);
    }
  };

  const unavailable = faceCheck.status === "unavailable";
  const qualityStuck = cameraStartedAt !== null && now - cameraStartedAt > QUALITY_WAIT_MS && !faceCheck.assessment?.ok;
  const canSkip = attempts >= MAX_ATTEMPTS || unavailable || qualityStuck;
  const livenessDone = challengeState === "passed" || skipReason !== null;
  const canCapture = Boolean(stream) && livenessDone && (Boolean(faceCheck.assessment?.ok) || skipReason !== null);

  const startChallenge = () => {
    challenge.current.start(Date.now());
    setProgress([0, 0]);
    setChallengeState("running");
  };

  const skip = () => setSkipReason(unavailable ? "DETECTOR_UNAVAILABLE" : attempts >= MAX_ATTEMPTS ? "TIMEOUT" : "QUALITY_NOT_REACHED");

  const capture = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")?.drawImage(video, 0, 0);
    const sample = faceCheck.sample;
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        // Прежний URL освобождает эффект выше при смене snapshot.
        setSnapshot({ blob, url: URL.createObjectURL(blob), sample });
      },
      "image/jpeg",
      0.85,
    );
  };

  const details = (): IdentityCaptureDetails => {
    const liveness: LivenessResult =
      challengeState === "passed"
        ? { challenge: LIVENESS_CHALLENGE, passed: true, duration_ms: Math.round(passedAt ?? 0), attempts: attempts + 1 }
        : { challenge: LIVENESS_CHALLENGE, passed: false, duration_ms: 0, attempts, reason: skipReason ?? "NOT_ATTEMPTED" };
    const sample = snapshot?.sample;
    return {
      liveness,
      ...(sample ? { quality: sample.quality, faces: sample.faceCount, confidence: sample.face?.score ?? sample.confidence } : {}),
      ...(faceCheck.modelVersion ? { model_version: faceCheck.modelVersion } : {}),
    };
  };

  const send = async () => {
    if (!snapshot) return;
    if (snapshot.blob.size > maxBytes) {
      setLocalError(t("exam.identity.tooLarge"));
      return;
    }
    setBusy(true);
    setError(null);
    setLocalError(null);
    try {
      const finished = await onSubmit({ blob: snapshot.blob, digest: await sha256Hex(snapshot.blob), details: encodeDetails(details()) });
      if (finished) {
        stream?.getTracks().forEach((track) => track.stop());
        setStream(null);
      } else {
        setSnapshot(null);
      }
    } catch (cause) {
      setError(cause instanceof ApiError ? cause : new ApiError(0, String(cause), { code: "NETWORK" }));
    } finally {
      setBusy(false);
    }
  };

  const liveSample = faceCheck.sample;
  const assessment = faceCheck.assessment;
  const livenessValue =
    skipReason !== null
      ? t("student.face.stat.livenessSkipped")
      : challengeState === "passed"
        ? t("student.face.stat.livenessPassed")
        : challengeState === "running"
          ? t("student.face.stat.livenessRunning", { left: Math.round(progress[0] * 100), right: Math.round(progress[1] * 100) })
          : challengeState === "timeout"
            ? t("student.face.stat.livenessTimeout")
            : t("student.face.stat.livenessIdle");
  const qualityValue =
    faceCheck.status === "unavailable"
      ? t("student.face.stat.unavailable")
      : !liveSample || !assessment
        ? t("student.face.stat.analyzing")
        : t(assessment.ok ? "student.face.stat.qualityOk" : `student.face.stat.issue.${assessment.issue ?? "LOW_CONFIDENCE"}`, {
            value: Math.round(liveSample.quality * 100),
          });
  const facesValue = faceCheck.status === "unavailable" || !liveSample ? "—" : String(liveSample.faceCount);

  return (
    <section className="student-card step-card identity-step face-capture" aria-labelledby={headingId}>
      <div className="student-card-head">
        <div>
          <h2 id={headingId}>{title}</h2>
          <p>{intro}</p>
        </div>
        <span className="badge ai">
          <Icon name="sparkle" size={14} strokeWidth={2} />
          {t("student.face.badge")}
        </span>
      </div>
      <div className="identity-grid face-panels">
        <figure className="camera-preview face-live" data-live={stream ? "true" : "false"}>
          <video ref={videoRef} muted playsInline aria-label={t("exam.identity.previewLabel")} />
          {!stream && (
            <div className="face-live-off">
              <span className="face-live-off-icon" aria-hidden="true">
                <Icon name="camera" size={28} />
              </span>
              <b>{t("student.face.cameraOff")}</b>
              <span>{t("student.face.cameraOffHint")}</span>
            </div>
          )}
          {stream && (
            <>
              <div className="face-hud" aria-hidden="true">
                <span />
                <span />
                <span />
                <span />
              </div>
              {!snapshot && <div className="face-beam" aria-hidden="true" />}
              <span className="face-chip face-chip-live mono" aria-hidden="true">
                <span className="face-rec" />
                LIVE
              </span>
              <dl className="face-stats" aria-live="off">
                <div>
                  <dt>{t("student.face.stat.liveness")}</dt>
                  <dd className={challengeState === "passed" ? "ok" : undefined}>{livenessValue}</dd>
                </div>
                <div>
                  <dt>{t("student.face.stat.quality")}</dt>
                  <dd className={assessment?.ok ? "ok" : assessment ? "warn" : undefined}>{qualityValue}</dd>
                </div>
                <div>
                  <dt>{t("student.face.stat.faces")}</dt>
                  <dd className={liveSample ? (liveSample.faceCount === 1 ? "ok" : "warn") : undefined}>{facesValue}</dd>
                </div>
              </dl>
            </>
          )}
          <figcaption className="sr-only">{t("exam.identity.previewLabel")}</figcaption>
        </figure>
        <figure className="camera-preview face-shot">
          <figcaption className="face-shot-head">
            <b>{purpose === "reference" ? t("student.face.referenceTitle") : t("exam.identity.snapshotLabel")}</b>
            <span className="mono">{purpose === "reference" ? t("student.face.referenceMeta") : t("student.face.identityMeta")}</span>
          </figcaption>
          {snapshot ? (
            <>
              <img src={snapshot.url} alt={t("exam.identity.snapshotLabel")} />
              <span className="face-chip face-chip-ok">
                <Icon name="check" size={12} strokeWidth={3} />
                {t("student.face.snapshotTaken")}
              </span>
            </>
          ) : (
            <div className="face-shot-empty" aria-hidden="true">
              <Icon name="face" size={40} strokeWidth={1.5} />
              <span>{t("student.face.snapshotEmpty")}</span>
            </div>
          )}
        </figure>
      </div>
      {result}
      {stream && (
        <IdentityLiveness
          faceCheck={faceCheck}
          challenge={challengeState}
          progress={progress}
          attempts={attempts}
          skipped={skipReason !== null}
          canSkip={canSkip}
          disabled={busy}
          onStart={startChallenge}
          onSkip={skip}
        />
      )}
      {children}
      {cameraError && <Alert tone="error">{t("exam.identity.cameraError")}</Alert>}
      {localError && <Alert tone="error">{localError}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="student-card-footer">
        <p className="muted small-text">{purpose === "reference" ? t("student.face.referenceNote") : t("student.face.identityNote")}</p>
        {!completed && (
        <div className="step-actions">
          {!stream ? (
            <button type="button" className="btn btn-primary btn-lg" data-testid="identity-start-camera" onClick={() => void startCamera()} disabled={busy}>
              <Icon name="camera" size={18} />
              {t("exam.identity.startCamera")}
            </button>
          ) : (
            <button
              type="button"
              className={snapshot ? "secondary large" : "btn btn-primary btn-lg"}
              data-testid={snapshot ? "identity-retake" : "identity-capture"}
              onClick={capture}
              disabled={busy || !canCapture}
            >
              {snapshot ? t("exam.identity.retake") : t("exam.identity.capture")}
            </button>
          )}
          {snapshot && (
            <button type="button" className="btn btn-primary btn-lg" data-testid="identity-send" onClick={() => void send()} disabled={busy || sendBlocked}>
              {busy ? t("exam.identity.sending") : t("exam.identity.send")}
              <Icon name="chevronRight" size={18} />
            </button>
          )}
        </div>
        )}
      </div>
    </section>
  );
}
