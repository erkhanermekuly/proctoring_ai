import { forwardRef } from "react";
import { useTranslation } from "react-i18next";

import { initials } from "../../../lib/format";
import { parseServerDate } from "../../../lib/time";
import { Icon } from "../../Icon";
import { eventTypeLabel } from "../incidentText";
import { avatarColor, liveState, rowBand, type LiveRow } from "./liveModel";

export type TileAction = "watch" | "message" | "manual" | "terminate" | "details";

interface StudentTileProps {
  row: LiveRow;
  selected: boolean;
  onSelect: (sessionId: string) => void;
  onAction: (sessionId: string, action: TileAction) => void;
  onReview: (sessionId: string) => void;
  /** Разрешены живые действия (право proctoring.control и не «Проверка по записи»). */
  liveControl: boolean;
  /** Почему живые действия недоступны (подсказка вместо кнопок). */
  controlHint: string | null;
  timeFormat: Intl.DateTimeFormat;
}

/** Устройства, состояние которых видно на плитке идущей попытки. */
const DEVICES = [
  { key: "camera", icon: "camera" },
  { key: "microphone", icon: "mic" },
  { key: "screen", icon: "screen" },
] as const;

/**
 * Плитка студента. Идущая попытка сразу видна: метка «● Сдаёт сейчас», состояние камеры,
 * микрофона и экрана и кнопка «Смотреть» (без предварительного выбора плитки). До начала —
 * этап подготовки (проверка оборудования, личности, готов). Рамка — полоса риска.
 * Выбор — кнопка (aria-pressed); остальные действия выбранного студента — под ней.
 */
export const StudentTile = forwardRef<HTMLButtonElement, StudentTileProps>(function StudentTile(
  { row, selected, onSelect, onAction, onReview, liveControl, controlHint, timeFormat },
  ref,
) {
  const { t } = useTranslation();
  const state = liveState(row);
  const band = rowBand(row);
  const running = state === "online" || state === "offline";
  const frame = running ? `risk-frame-${band}` : "frame-idle";
  const status = t(`sessionStatus.${String(row.status)}`, { defaultValue: String(row.status) });
  const hasProgress = typeof row.question_count === "number" && row.question_count > 0;
  const answered = row.answered_count ?? 0;
  const lastEventTime = row.last_event_at ? timeFormat.format(parseServerDate(row.last_event_at)) : null;
  const note = row.last_event_type
    ? lastEventTime
      ? t("live.tile.lastEvent", { event: eventTypeLabel(t, row.last_event_type), time: lastEventTime })
      : eventTypeLabel(t, row.last_event_type)
    : state === "online"
      ? t("live.tile.quiet")
      : status;
  const noteTone = row.last_event_type && band !== "ok" ? `risk-text-${band}` : "";
  const canTerminate = liveControl && running;
  const canMessage = liveControl && running;
  const online = state === "online";
  const stage = state === "waiting" ? t(`live.tile.stage.${String(row.status)}`, { defaultValue: status }) : null;
  const deviceState = (key: (typeof DEVICES)[number]["key"]) => row.sensors?.[key] ?? "unknown";

  return (
    <li className={`live-tile ${frame}${selected ? " selected" : ""}${running ? "" : " dimmed"}`}>
      <button ref={ref} type="button" className="live-tile-main" aria-pressed={selected} onClick={() => onSelect(row.id)}>
        <span className="live-tile-media">
          {online ? (
            <span className="live-tile-live live-tile-band">
              <span className="live-dot" aria-hidden="true" />
              {t("live.tile.live")}
            </span>
          ) : state === "offline" ? (
            <span className="badge warning live-tile-band">{status}</span>
          ) : (
            <span className={`badge ${state === "finished" ? "neutral" : "info"} live-tile-band`}>{status}</span>
          )}
          {hasProgress && (
            <span className="live-tile-progress mono">
              <span aria-hidden="true">{t("live.tile.progress", { answered, total: row.question_count })}</span>
              <span className="sr-only">{t("live.tile.progressLabel", { answered, total: row.question_count })}</span>
            </span>
          )}
          <span className="avatar live-tile-avatar" style={{ background: avatarColor(row.student_id || row.id) }} aria-hidden="true">
            {initials(row.student_name)}
          </span>
          {hasProgress && (
            <span className="live-tile-bar" aria-hidden="true">
              <span style={{ width: `${Math.min(100, Math.round((answered / (row.question_count as number)) * 100))}%` }} />
            </span>
          )}
        </span>
        <span className="live-tile-body">
          <span className="live-tile-name">{row.student_name}</span>
          {running && (
            <span className="live-tile-meta">
              <span className={`live-tile-risk risk-text-${band}`}>{t(`risk.band.${band}`)}</span>
              {DEVICES.map((device) => {
                const value = deviceState(device.key);
                if (value === "not_required") return null;
                const label = t("live.tile.device", {
                  device: t(`monitoring.sensors.${device.key}`),
                  state: t(`monitoring.sensors.state.${value}`, { defaultValue: value }),
                });
                return (
                  <span key={device.key} className={`live-tile-device device-${value}`} title={label} role="img" aria-label={label}>
                    <Icon name={device.icon} size={13} />
                  </span>
                );
              })}
            </span>
          )}
          <span className={`live-tile-note ${noteTone}`}>{stage ?? note}</span>
          {row.open_incidents > 0 && <span className="live-tile-open">{t("live.tile.openIncidents", { count: row.open_incidents })}</span>}
        </span>
      </button>
      {running && (
        <div className="live-tile-cta">
          {liveControl ? (
            <button type="button" className="primary small" onClick={() => onAction(row.id, "watch")} aria-label={t("live.tile.watchNamed", { name: row.student_name })}>
              <Icon name="camera" size={16} />
              {t("live.tile.watch")}
            </button>
          ) : (
            <button type="button" className="tonal small" onClick={() => onAction(row.id, "details")} aria-label={t("live.tile.openNamed", { name: row.student_name })}>
              {t("live.tile.open")}
              <Icon name="chevronRight" size={16} />
            </button>
          )}
        </div>
      )}
      {selected && (
        <div className="live-tile-actions" role="group" aria-label={t("live.actions.label", { name: row.student_name })}>
          {liveControl ? (
            <div className="live-tile-icons">
              <button type="button" className="live-act watch" onClick={() => onAction(row.id, "watch")} disabled={!running} title={t("live.actions.watch")} aria-label={t("live.actions.watch")}>
                <Icon name="camera" size={18} />
              </button>
              <button type="button" className="live-act message" onClick={() => onAction(row.id, "message")} disabled={!canMessage} title={t("live.actions.message")} aria-label={t("live.actions.message")}>
                <Icon name="message" size={18} />
              </button>
              <button type="button" className="live-act flag" onClick={() => onAction(row.id, "manual")} title={t("live.actions.flag")} aria-label={t("live.actions.flag")}>
                <Icon name="flag" size={18} />
              </button>
              <button type="button" className="live-act stop" onClick={() => onAction(row.id, "terminate")} disabled={!canTerminate} title={t("live.actions.terminate")} aria-label={t("live.actions.terminate")}>
                <Icon name="stop" size={18} />
              </button>
            </div>
          ) : (
            controlHint && <p className="live-tile-hint">{controlHint}</p>
          )}
          <div className="live-tile-links">
            <button type="button" className="tonal small" onClick={() => onAction(row.id, "details")}>
              {t("live.actions.details")}
            </button>
            <button type="button" className="text-button small" onClick={() => onReview(row.id)}>
              {t("live.actions.review")}
              <Icon name="chevronRight" size={16} />
            </button>
          </div>
        </div>
      )}
    </li>
  );
});
