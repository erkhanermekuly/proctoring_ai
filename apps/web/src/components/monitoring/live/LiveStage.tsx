import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import { Icon } from "../../Icon";
import { eventTypeLabel } from "../incidentText";
import type { LiveStreamState } from "./useLiveStream";

interface LiveProps {
  stream: LiveStreamState;
  /** ФИО студента: подписи видео и предупреждение о лице. */
  name: string;
}

function LiveVideo({ stream, label, className }: { stream: MediaStream; label: string; className: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== stream) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} className={className} autoPlay playsInline muted aria-label={label} />;
}

function LiveChip() {
  return (
    <span className="wall-live-chip">
      <span className="wall-live-dot" aria-hidden="true" />
      LIVE
    </span>
  );
}

/** Камера студента или причина, почему её нет. */
function LiveCamera({ stream, name, iconSize }: LiveProps & { iconSize: number }) {
  const { t } = useTranslation();
  if (stream.camera) {
    return (
      <>
        <LiveVideo stream={stream.camera} className="wall-camera" label={t("live.camera.cameraOf", { name })} />
        {stream.state === "live" && <LiveChip />}
      </>
    );
  }
  const lost = stream.state === "live" || stream.state === "unavailable" || stream.state === "failed";
  return (
    <div className="wall-placeholder">
      <Icon name={lost ? "cameraOff" : "camera"} size={iconSize} />
      {/* Соединение есть, а камеры в нём нет: виден только монитор. */}
      <p>{t(`live.camera.state.${stream.state === "live" ? "unavailable" : stream.state}`)}</p>
      {stream.state === "connecting" && <span className="spinner" aria-hidden="true" />}
    </div>
  );
}

/** Сигнал ИИ о лице в кадре. ФИО уже подписано рядом, поэтому его слышит только экранный диктор. */
function FaceAlert({ stream, name }: LiveProps) {
  const { t } = useTranslation();
  if (!stream.faceAlert) return null;
  return (
    <span className="wall-face-alert" role="alert">
      <span className="sr-only">{name} · </span>
      {eventTypeLabel(t, stream.faceAlert)}
    </span>
  );
}

/** Плитка видеостены: камера, в углу над предупреждением — монитор или отметка, что его не показывают. */
export function LiveTile({ stream, name }: LiveProps) {
  const { t } = useTranslation();
  return (
    <>
      <LiveCamera stream={stream} name={name} iconSize={26} />
      <span className="wall-corner">
        {stream.screen ? (
          <LiveVideo stream={stream.screen} className="wall-screen" label={t("live.camera.screenOf", { name })} />
        ) : stream.screenShare === "inactive" ? (
          <span className="wall-screen-off">
            <Icon name="screen" size={14} />
            {t("live.screen.inactiveShort")}
          </span>
        ) : null}
        <FaceAlert stream={stream} name={name} />
      </span>
    </>
  );
}

/**
 * Студент крупно: монитор и камера рядом. Поверх монитора ничего нет: вкладки браузера и уведомления
 * стоят по краям экрана. Чтобы прочитать мелкий текст, его разворачивают во весь экран. Если
 * монитора нет, проверяющий видит причину: студент его не показывает или экзамен не требует.
 */
export function LiveStage({ stream, name }: LiveProps) {
  const { t } = useTranslation();
  const monitor = useRef<HTMLDivElement>(null);
  const withScreen = stream.screen !== null || stream.screenShare === "inactive";
  const openFullscreen = () => void monitor.current?.requestFullscreen?.().catch(() => undefined);
  return (
    <div className="live-stage">
      <div className={`live-stage-grid${withScreen ? " with-screen" : ""}`}>
        {withScreen && (
          <div ref={monitor} className="live-stage-box live-stage-screen">
            {stream.screen ? (
              <LiveVideo stream={stream.screen} className="wall-screen" label={t("live.camera.screenOf", { name })} />
            ) : (
              <div className="wall-placeholder">
                <Icon name="screen" size={36} />
                <p>{t("live.screen.inactive")}</p>
              </div>
            )}
          </div>
        )}
        <div className="live-stage-box live-stage-camera">
          <LiveCamera stream={stream} name={name} iconSize={withScreen ? 26 : 36} />
          <FaceAlert stream={stream} name={name} />
        </div>
        <div className="live-stage-notes muted small-text">
          {stream.screen && (
            <button type="button" className="secondary small" onClick={openFullscreen}>
              <Icon name="frame" size={16} />
              {t("live.screen.fullscreen")}
            </button>
          )}
          {stream.screenShare === "not_required" && (
            <p>
              <Icon name="screen" size={16} />
              {t("live.screen.notRequired")}
            </p>
          )}
          <p>
            <Icon name="eye" size={16} />
            {t("live.camera.hint")}
          </p>
        </div>
      </div>
    </div>
  );
}
