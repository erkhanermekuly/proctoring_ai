import { useCallback, useEffect, useImperativeHandle, useRef, useState, forwardRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { useFaceCheck } from "../../proctoring/useFaceCheck";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import "../../styles/student.css";

export interface LocalFaceCameraHandle {
  /** Выровненное лицо следующего пригодного кадра; null — за `timeoutMs` пригодного кадра не было. */
  nextCrop: (timeoutMs: number) => Promise<ArrayBuffer | null>;
  /** Кадр предпросмотра в JPEG (до 960 px по большей стороне); только для пробы HYBRID_IDENTITY. */
  snapshot: () => Promise<Blob | null>;
  /** false — локальный анализ кадра недоступен, выровненного лица не будет. */
  detectorAvailable: () => boolean;
  stop: () => void;
}

interface LocalFaceCameraProps {
  /** Камера включена: кнопки действия получают доступ к кадрам. */
  onLive?: (live: boolean) => void;
  children?: ReactNode;
}

const POLL_MS = 150;
/** Пауза между кадрами шаблона: соседние кадры почти одинаковы и ничего не добавляют. */
const FRAME_GAP_MS = 350;
/** Сервер всё равно уменьшает кадр до этого размера: лишние пиксели не передаются. */
const SNAPSHOT_SIDE = 960;

/**
 * Камера для сверки на устройстве: предпросмотр, качество кадра и выровненное лицо для
 * локального воркера. Сам компонент ничего не отправляет: снимок (`snapshot`) отдаётся только
 * шагу HYBRID_IDENTITY по его запросу, в LOCAL_ONLY он не вызывается.
 */
export const LocalFaceCamera = forwardRef<LocalFaceCameraHandle, LocalFaceCameraProps>(function LocalFaceCamera({ onLive, children }, ref) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const mounted = useMountedRef();
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [cameraError, setCameraError] = useState(false);
  const faceCheck = useFaceCheck(stream);
  const check = useRef(faceCheck);
  check.current = faceCheck;
  const lastCropAt = useRef(0);
  const liveRef = useRef(onLive);
  liveRef.current = onLive;

  useEffect(() => {
    liveRef.current?.(stream !== null);
    return () => stream?.getTracks().forEach((track) => track.stop());
  }, [stream]);

  const stop = useCallback(() => setStream(null), []);

  const nextCrop = useCallback(async (timeoutMs: number): Promise<ArrayBuffer | null> => {
    const deadline = Date.now() + timeoutMs;
    while (mounted.current && Date.now() < deadline) {
      const current = check.current;
      if (current.status === "unavailable") return null;
      if (current.assessment?.ok && Date.now() - lastCropAt.current >= FRAME_GAP_MS) {
        const crop = await current.faceCrop();
        if (crop) {
          lastCropAt.current = Date.now();
          return crop;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return null;
  }, [mounted]);

  const snapshot = useCallback(async (): Promise<Blob | null> => {
    const video = videoRef.current;
    if (!video?.videoWidth) return null;
    const scale = Math.min(1, SNAPSHOT_SIDE / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
  }, []);
  const detectorAvailable = useCallback(() => check.current.status !== "unavailable", []);

  useImperativeHandle(ref, () => ({ nextCrop, snapshot, detectorAvailable, stop }), [nextCrop, snapshot, detectorAvailable, stop]);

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
    } catch {
      setCameraError(true);
    }
  };

  const sample = faceCheck.sample;
  const assessment = faceCheck.assessment;
  const qualityValue =
    faceCheck.status === "unavailable"
      ? t("student.face.stat.unavailable")
      : !sample || !assessment
        ? t("student.face.stat.analyzing")
        : t(assessment.ok ? "student.face.stat.qualityOk" : `student.face.stat.issue.${assessment.issue ?? "LOW_CONFIDENCE"}`, {
            value: Math.round(sample.quality * 100),
          });

  return (
    <div className="local-face">
      <figure className="camera-preview face-live" data-live={stream ? "true" : "false"}>
        <video ref={videoRef} muted playsInline aria-label={t("exam.identity.previewLabel")} />
        {!stream && (
          <div className="face-live-off">
            <span className="face-live-off-icon" aria-hidden="true">
              <Icon name="camera" size={28} />
            </span>
            <b>{t("student.face.cameraOff")}</b>
            <span>{t("localIdentity.cameraHint")}</span>
          </div>
        )}
        {stream && (
          <dl className="face-stats" aria-live="off">
            <div>
              <dt>{t("student.face.stat.quality")}</dt>
              <dd className={assessment?.ok ? "ok" : assessment ? "warn" : undefined}>{qualityValue}</dd>
            </div>
            <div>
              <dt>{t("student.face.stat.faces")}</dt>
              <dd className={sample ? (sample.faceCount === 1 ? "ok" : "warn") : undefined}>
                {faceCheck.status === "unavailable" || !sample ? "—" : String(sample.faceCount)}
              </dd>
            </div>
          </dl>
        )}
        <figcaption className="sr-only">{t("exam.identity.previewLabel")}</figcaption>
      </figure>
      {cameraError && <Alert tone="error">{t("exam.identity.cameraError")}</Alert>}
      {stream && faceCheck.status === "unavailable" && <Alert tone="warning">{t("localIdentity.detectorUnavailable")}</Alert>}
      <div className="step-actions">
        {!stream && (
          <button type="button" className="btn btn-primary btn-lg" data-testid="local-identity-camera" onClick={() => void startCamera()}>
            <Icon name="camera" size={18} />
            {t("exam.identity.startCamera")}
          </button>
        )}
        {children}
      </div>
    </div>
  );
});
