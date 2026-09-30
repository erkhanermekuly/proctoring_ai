import { useTranslation } from "react-i18next";

import { formatDateTime } from "../../lib/format";
import type { MonitoredSession } from "../../lib/types";

const ICONS: Record<string, string> = {
  active: "✓",
  inactive: "✕",
  starting: "…",
  not_required: "—",
  unavailable: "!",
  stopped: "■",
  disabled: "⊘",
  unknown: "?",
  VERIFIED: "✓",
  CAPTURED: "◔",
  REJECTED: "✕",
  NONE: "—",
};

interface SensorItem {
  key: string;
  state: string;
  text: string;
}

const RUNNING = new Set(["IN_PROGRESS", "TEMP_OFFLINE"]);

/** Состояние устройств студента: иконка-форма + текст (не только цвет), время обновления. */
export function SensorBadges({ session, compact = false }: { session: MonitoredSession; compact?: boolean }) {
  const { t, i18n } = useTranslation();
  const sensors = session.sensors ?? null;
  const state = (value: string | null | undefined) => value ?? "unknown";
  const deviceText = (value: string) => t(`monitoring.sensors.state.${value}`, { defaultValue: value });
  const running = RUNNING.has(String(session.status));
  // monitoring.sensors.network — объект состояний, а не подпись: подпись берётся отдельно.
  const sensorLabel = (key: string) => (key === "network" ? t("live.sensorNetwork") : t(`monitoring.sensors.${key}`));
  const network = session.status === "TEMP_OFFLINE" ? "inactive" : running ? "active" : "not_required";
  const items: SensorItem[] = [
    { key: "camera", state: state(sensors?.camera), text: deviceText(state(sensors?.camera)) },
    { key: "microphone", state: state(sensors?.microphone), text: deviceText(state(sensors?.microphone)) },
    { key: "screen", state: state(sensors?.screen), text: deviceText(state(sensors?.screen)) },
    {
      key: "ai",
      state: state(sensors?.ai),
      text: [deviceText(state(sensors?.ai)), sensors?.fps ? t("monitoring.sensors.fps", { fps: sensors.fps }) : null]
        .filter(Boolean)
        .join(" · "),
    },
    {
      key: "fullscreen",
      state: sensors?.fullscreen === undefined ? "unknown" : sensors.fullscreen ? "active" : "inactive",
      text: sensors?.fullscreen === undefined ? deviceText("unknown") : t(`monitoring.sensors.fullscreenState.${sensors.fullscreen ? "on" : "off"}`),
    },
    { key: "network", state: network, text: t(`monitoring.sensors.network.${network}`) },
  ];
  if (session.identity_status) {
    const identity = String(session.identity_status);
    items.push({ key: "identity", state: identity, text: t(`monitoring.identityStatus.${identity}`, { defaultValue: identity }) });
  }
  return (
    <div className={`sensor-badges${compact ? " compact" : ""}`}>
      <ul aria-label={t("monitoring.sensors.title")}>
        {items.map((item) => (
          <li key={item.key} className="sensor" data-state={item.state} title={`${sensorLabel(item.key)}: ${item.text}`}>
            <span className="sensor-icon" aria-hidden="true">
              {ICONS[item.state] ?? "?"}
            </span>
            <span className={compact ? "sr-only" : "sensor-label"}>
              {sensorLabel(item.key)}: {item.text}
            </span>
          </li>
        ))}
      </ul>
      {!compact && session.sensor_updated_at && (
        <small className="muted">{t("monitoring.sensors.updated", { time: formatDateTime(session.sensor_updated_at, i18n.language) })}</small>
      )}
      {!compact && !sensors && running && <small className="muted">{t("monitoring.sensors.none")}</small>}
    </div>
  );
}
