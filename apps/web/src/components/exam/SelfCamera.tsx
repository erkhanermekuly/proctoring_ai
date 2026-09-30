import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { DeviceState } from "../../lib/proctoringController";
import { Icon } from "../Icon";

interface SelfCameraProps {
  /** The proctoring camera stream (reused, never a second capture); null while the camera is off. */
  stream: MediaStream | null;
  camera: DeviceState;
}

/**
 * Floating «Your camera» card: the student sees what the proctoring camera sees. Mint frame
 * while the camera works, amber «Attention» when it does not (the state is also written).
 * It can be collapsed so it never hides the question.
 */
export function SelfCamera({ stream, camera }: SelfCameraProps) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const ok = camera === "active" && stream !== null;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.srcObject !== stream) video.srcObject = stream;
    if (stream) void video.play().catch(() => undefined);
  }, [stream, collapsed]);

  return (
    <aside className={`self-camera ${ok ? "ok" : "attention"}${collapsed ? " collapsed" : ""}`} aria-label={t("student.selfCam.title")}>
      <div className="self-camera-head">
        <span className="self-camera-title">{t("student.selfCam.title")}</span>
        <span className="self-camera-state">
          {ok ? <span className="dot" aria-hidden="true" /> : <Icon name="warning" size={14} strokeWidth={2.2} />}
          {ok ? t("student.selfCam.ok") : camera === "starting" ? t("student.selfCam.starting") : t("student.selfCam.attention")}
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
            <video ref={videoRef} muted playsInline aria-hidden="true" />
          ) : (
            <p className="self-camera-off">
              <Icon name="cameraOff" size={22} />
              {camera === "starting" ? t("student.selfCam.starting") : t("student.selfCam.off")}
            </p>
          )}
        </div>
      )}
    </aside>
  );
}
