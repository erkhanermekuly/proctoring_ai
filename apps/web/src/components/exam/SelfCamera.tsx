import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { DeviceState } from "../../lib/proctoringController";
import type { CameraAlert } from "../../proctoring/cameraAlerts";
import { Icon, type IconName } from "../Icon";

const ALERT_ICONS: Record<CameraAlert, IconName> = {
  multiple_faces: "users",
  phone: "phone",
  book: "exams",
  no_face: "face",
  dark: "cameraOff",
};

interface SelfCameraProps {
  /** The proctoring camera stream (reused, never a second capture); null while the camera is off. */
  stream: MediaStream | null;
  camera: DeviceState;
  /** Что AI видит в кадре прямо сейчас: предупреждение поверх видео. */
  alerts?: readonly CameraAlert[];
}

/**
 * Floating «Your camera» card: the student sees what the proctoring camera sees. Mint frame
 * while the camera works, amber «Attention» when it does not (the state is also written).
 * It can be collapsed so it never hides the question. AI warnings (several people, a phone,
 * nobody in view…) are shown over the video — and in the collapsed card too.
 */
export function SelfCamera({ stream, camera, alerts = [] }: SelfCameraProps) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const ok = camera === "active" && stream !== null;
  const warn = ok && alerts.length > 0;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.srcObject !== stream) video.srcObject = stream;
    if (stream) void video.play().catch(() => undefined);
  }, [stream, collapsed]);

  const alertList = (
    <ul className="self-camera-alerts" aria-label={t("student.selfCam.alerts.label")}>
      {alerts.map((alert) => (
        <li key={alert} className={`self-camera-alert ${alert}`}>
          <Icon name={ALERT_ICONS[alert]} size={16} strokeWidth={2.2} />
          {t(`student.selfCam.alerts.${alert}`)}
        </li>
      ))}
    </ul>
  );

  return (
    <aside className={`self-camera ${ok ? "ok" : "attention"}${warn ? " alerting" : ""}${collapsed ? " collapsed" : ""}`} aria-label={t("student.selfCam.title")}>
      <div className="self-camera-head">
        <span className="self-camera-title">{t("student.selfCam.title")}</span>
        <span className="self-camera-state">
          {ok && !warn ? <span className="dot" aria-hidden="true" /> : <Icon name="warning" size={14} strokeWidth={2.2} />}
          {warn ? t("student.selfCam.attention") : ok ? t("student.selfCam.ok") : camera === "starting" ? t("student.selfCam.starting") : t("student.selfCam.attention")}
        </span>
        <button
          type="button"
          className="self-camera-toggle"
          aria-expanded={!collapsed}
          aria-label={collapsed ? t("student.selfCam.show") : t("student.selfCam.hide")}
          title={collapsed ? t("student.selfCam.show") : t("student.selfCam.hide")}
          onClick={() => setCollapsed((value) => !value)}
        >
          <Icon name={collapsed ? "chevronDown" : "close"} size={16} />
        </button>
      </div>
      {!collapsed && (
        <div className="self-camera-frame">
          {stream ? (
            <>
              <video ref={videoRef} muted playsInline aria-hidden="true" />
              {warn && alertList}
            </>
          ) : (
            <p className="self-camera-off">
              <Icon name="cameraOff" size={22} />
              {camera === "starting" ? t("student.selfCam.starting") : t("student.selfCam.off")}
            </p>
          )}
        </div>
      )}
      {collapsed && warn && alertList}
      <p className="sr-only" role="status" aria-live="assertive">
        {warn ? alerts.map((alert) => t(`student.selfCam.alerts.${alert}`)).join(". ") : ""}
      </p>
    </aside>
  );
}
