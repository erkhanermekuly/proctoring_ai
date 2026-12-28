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

/** Камера студента или причина, почему её нет; поверх — сигнал ИИ о лице в кадре. */
function LiveCamera({ stream, name, iconSize }: LiveProps & { iconSize: number }) {
  const { t } = useTranslation();
  const lost = stream.state === "live" || stream.state === "unavailable" || stream.state === "failed";
  return (
    <>
      {stream.camera ? (
        <LiveVideo stream={stream.camera} className="wall-camera" label={t("live.camera.cameraOf", { name })} />
      ) : (
        <div className="wall-placeholder">
          <Icon name={lost ? "cameraOff" : "camera"} size={iconSize} />
          {/* Соединение есть, а камеры в нём нет: виден только монитор. */}
          <p>{t(`live.camera.state.${stream.state === "live" ? "unavailable" : stream.state}`)}</p>
          {stream.state === "connecting" && <span className="spinner" aria-hidden="true" />}
        </div>
      )}
      {stream.faceAlert && <span className="wall-face-alert" role="alert">{name} · {eventTypeLabel(t, stream.faceAlert)}</span>}
    </>
  );
}

/** Плитка видеостены: камера, в углу — монитор или отметка, что студент его не показывает. */
export function LiveTile({ stream, name }: LiveProps) {
  const { t } = useTranslation();
  return (
    <>
      <LiveCamera stream={stream} name={name} iconSize={26} />
      {stream.screen ? (
        <LiveVideo stream={stream.screen} className="wall-screen" label={t("live.camera.screenOf", { name })} />
      ) : stream.screenShare === "inactive" ? (
        <span className="wall-screen-off">
          <Icon name="screen" size={14} />
          {t("live.screen.inactiveShort")}
        </span>
      ) : null}
      {stream.state === "live" && <LiveChip />}
    </>
  );
}

/**
 * Студент крупно: монитор и камера рядом. Камера монитор не закрывает — уведомления и мессенджеры
 * появляются в углу экрана, — а сам он разворачивается во весь экран, чтобы прочитать мелкий текст.
 * Если монитора нет, проверяющий видит причину: студент его не показывает или экзамен не требует.
 */
export function LiveStage({ stream, name }: LiveProps) {
  const { t } = useTranslation();
  const monitor = useRef<HTMLDivElement>(null);
  const withScreen = stream.screen !== null || stream.screenShare === "inactive";
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void monitor.current?.requestFullscreen?.().catch(() => undefined);
  };
  return (
    <div className="live-stage">
      <div className={`live-stage-grid${withScreen ? " with-screen" : ""}`}>
        {withScreen && (
          <div ref={monitor} className="live-stage-box live-stage-screen">
            {stream.screen ? (
              <>
                <LiveVideo stream={stream.screen} className="wall-screen" label={t("live.camera.screenOf", { name })} />
                {stream.state === "live" && <LiveChip />}
                <button type="button" className="live-stage-full" onClick={toggleFullscreen} aria-label={t("live.screen.fullscreen")} title={t("live.screen.fullscreen")}>
                  <Icon name="frame" size={18} />
                </button>
              </>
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
          {!stream.screen && stream.state === "live" && <LiveChip />}
        </div>
        <div className="live-stage-notes muted small-text">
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
