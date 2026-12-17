import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import { eventTypeLabel } from "../incidentText";
import { Icon } from "../../Icon";
import { useLiveStream } from "./useLiveStream";

function Video({ stream, label, className }: { stream: MediaStream; label: string; className: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== stream) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} className={className} autoPlay playsInline muted aria-label={label} />;
}

/**
 * Прямой эфир одной идущей попытки (страница «Разбор сессий»): камера студента и, если он
 * демонстрирует экран, экран — в полном качестве, подключение сразу при открытии и
 * автоматическое переподключение. Видео идёт напрямую от студента и не записывается.
 */
export function LiveBroadcast({ sessionId, studentName }: { sessionId: string; studentName: string }) {
  const { t } = useTranslation();
  const stream = useLiveStream(sessionId, true, "full");
  return (
    <div className="broadcast">
      <div className="broadcast-stage">
        {stream.camera ? (
          <Video stream={stream.camera} className="wall-camera" label={t("live.camera.cameraOf", { name: studentName })} />
        ) : (
          <div className="wall-placeholder">
            <Icon name={stream.state === "unavailable" || stream.state === "failed" ? "cameraOff" : "camera"} size={36} />
            <p>{t(`live.camera.state.${stream.state}`)}</p>
            {stream.state === "connecting" && <span className="spinner" aria-hidden="true" />}
          </div>
        )}
        {stream.faceAlert && <span className="wall-face-alert" role="alert">{studentName} · {eventTypeLabel(t, stream.faceAlert)}</span>}
        {stream.screen && <Video stream={stream.screen} className="wall-screen" label={t("live.camera.screenOf", { name: studentName })} />}
        {stream.state === "live" && (
          <span className="wall-live-chip">
            <span className="wall-live-dot" aria-hidden="true" />
            LIVE
          </span>
        )}
      </div>
      <p className="muted small-text broadcast-note">
        <Icon name="eye" size={16} />
        {t("live.camera.hint")}
      </p>
    </div>
  );
}
