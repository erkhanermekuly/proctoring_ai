import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { ProctoringApi } from "../../hooks/useProctoring";
import type { DeviceState } from "../../lib/proctoringController";
import type { SocketStatus } from "../../lib/sessionSocket";
import { Alert } from "../Alert";
import { Icon, type IconName } from "../Icon";
import "../../styles/student.css";

interface ProctoringStatusBarProps {
  proctoring: ProctoringApi;
  online: boolean;
  socketStatus: SocketStatus;
  onResumeScreen?: () => void;
  /** Narrow column of the runner: a titled card with one item per row. */
  compact?: boolean;
}

const ITEM_ICONS: Record<string, IconName> = {
  camera: "camera",
  microphone: "mic",
  screen: "screen",
  network: "wifi",
  ai: "ai",
  fullscreen: "frame",
};

/** State mark next to the item: shape + text, never colour alone. */
const DEVICE_ICONS: Record<DeviceState, string> = {
  active: "✓",
  inactive: "✕",
  not_required: "—",
  starting: "…",
};

/** Студент всегда видит состояние камеры, микрофона, экрана, сети и AI (ТЗ §7, §27). */
export function ProctoringStatusBar({ proctoring, online, socketStatus, onResumeScreen, compact = false }: ProctoringStatusBarProps) {
  const { t } = useTranslation();
  const [reconnecting, setReconnecting] = useState(false);
  const [reconnectFailed, setReconnectFailed] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const deviceText = (state: DeviceState) =>
    state === "active"
      ? t("exam.proctoring.active")
      : state === "inactive"
        ? t("exam.proctoring.inactive")
        : state === "starting"
          ? t("exam.proctoring.starting")
          : t("exam.proctoring.notRequired");
  const aiText =
    proctoring.ai === "active"
      ? proctoring.aiInfo?.engine === "shape-detection"
        ? t("exam.proctoring.aiFallback")
        : proctoring.aiInfo?.objectDetection
          ? t("exam.proctoring.aiActiveFacesObjects")
          : t("exam.proctoring.aiActiveFaces")
      : proctoring.ai === "starting"
        ? t("exam.proctoring.aiStarting")
        : proctoring.ai === "disabled" || proctoring.ai === "not_required"
          ? t("proctoring.bar.aiDisabledByPolicy")
          : proctoring.ai === "stopped"
            ? t("exam.proctoring.aiDisabled")
            : proctoring.aiReason === "CAMERA_LOST" || proctoring.aiReason === "CAMERA_UNAVAILABLE"
              ? t("proctoring.bar.aiNeedsCamera")
              : t("exam.proctoring.aiUnavailable");
  const aiIcon = proctoring.ai === "active" ? "✓" : proctoring.ai === "starting" ? "…" : "—";
  // Сведения о движке видны текстом, а не только во всплывающей подсказке.
  const aiDetails =
    proctoring.ai === "active" && proctoring.aiInfo
      ? t("proctoring.bar.aiEngine", {
          engine: t(`proctoring.bar.engine.${proctoring.aiInfo.engine}`, { defaultValue: proctoring.aiInfo.engine }),
          fps: proctoring.fps ?? "—",
        })
      : null;
  const fullscreenRequired = Boolean(proctoring.settings?.require_fullscreen);
  const items: Array<{ key: string; label: string; state: string; icon: string; text: string; details?: string | null }> = [
    { key: "camera", label: t("exam.proctoring.camera"), state: proctoring.camera, icon: DEVICE_ICONS[proctoring.camera], text: deviceText(proctoring.camera) },
    { key: "microphone", label: t("exam.proctoring.microphone"), state: proctoring.microphone, icon: DEVICE_ICONS[proctoring.microphone], text: deviceText(proctoring.microphone) },
    { key: "screen", label: t("exam.proctoring.screen"), state: proctoring.screen, icon: DEVICE_ICONS[proctoring.screen], text: deviceText(proctoring.screen) },
    {
      key: "network",
      label: t("exam.proctoring.network"),
      state: online ? "active" : "inactive",
      icon: online ? "✓" : "✕",
      text: online ? (socketStatus === "open" ? t("proctoring.bar.onlineLive") : t("exam.proctoring.online")) : t("exam.proctoring.offline"),
    },
    { key: "ai", label: t("exam.proctoring.ai"), state: proctoring.ai === "active" ? "active" : proctoring.ai, icon: aiIcon, text: aiText, details: aiDetails },
  ];
  if (fullscreenRequired) {
    items.push({
      key: "fullscreen",
      label: t("proctoring.bar.fullscreen"),
      state: proctoring.fullscreen ? "active" : "inactive",
      icon: proctoring.fullscreen ? "✓" : "✕",
      text: proctoring.fullscreen ? t("proctoring.bar.fullscreenOn") : t("proctoring.bar.fullscreenOff"),
    });
  }

  const reconnect = async () => {
    setReconnecting(true);
    setReconnectFailed(false);
    const ok = await proctoring.reconnectCamera();
    if (!mounted.current) return;
    setReconnecting(false);
    setReconnectFailed(!ok);
  };

  return (
    <section className={`proctoring-bar${compact ? " compact" : ""}`} aria-label={t("exam.proctoring.label")}>
      {compact && <h2 className="proctoring-bar-title">{t("exam.proctoring.label")}</h2>}
      <ul>
        {items.map((item) => (
          <li key={item.key} data-state={item.state}>
            <span className="status-tile" aria-hidden="true">
              <Icon name={ITEM_ICONS[item.key] ?? "info"} size={16} />
            </span>
            <span className="status-body">
              <span className="status-label">{item.label}</span>
              <span className="status-line">
                <span className="status-icon" aria-hidden="true">
                  {item.icon}
                </span>
                <span className="status-text">{item.text}</span>
              </span>
              {item.details && <small className="status-details">{item.details}</small>}
            </span>
          </li>
        ))}
      </ul>
      {proctoring.cameraIssue && proctoring.camera !== "active" && (
        <Alert tone="warning" live="alert">
          <b>{proctoring.cameraIssue === "lost" ? t("proctoring.bar.cameraLostTitle") : t("proctoring.bar.cameraOffTitle")}</b>{" "}
          {t("proctoring.bar.cameraLostText")}{" "}
          <button type="button" className="secondary small" data-testid="proctoring-reconnect-camera" onClick={() => void reconnect()} disabled={reconnecting}>
            {reconnecting ? t("proctoring.bar.reconnecting") : t("proctoring.bar.reconnectCamera")}
          </button>
          {reconnectFailed && <span className="muted"> {t("proctoring.bar.reconnectFailed")}</span>}
        </Alert>
      )}
      {proctoring.identityUnavailable && (
        <Alert tone="info">
          <b>{t("proctoring.bar.identityUnavailableTitle")}</b> {t("proctoring.bar.identityUnavailableText")}
        </Alert>
      )}
      {fullscreenRequired && !proctoring.fullscreen && (
        <p className="bar-action">
          <span>{t("proctoring.bar.fullscreenHint")}</span>{" "}
          <button type="button" className="secondary small" data-testid="proctoring-return-fullscreen" onClick={() => void proctoring.requestFullscreen()}>
            {t("proctoring.bar.returnFullscreen")}
          </button>
        </p>
      )}
      {proctoring.screen === "inactive" && onResumeScreen && (
        <p className="bar-action">
          <button type="button" className="secondary small" onClick={onResumeScreen}>
            {t("exam.proctoring.resumeScreen")}
          </button>
        </p>
      )}
      <p className="proctoring-hint">{t("exam.proctoring.hint")}</p>
    </section>
  );
}
