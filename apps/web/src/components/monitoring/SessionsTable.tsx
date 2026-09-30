import { useTranslation } from "react-i18next";

import { formatDateTime, formatRelativeSeconds } from "../../lib/format";
import { EmptyState } from "../EmptyState";
import { StatusBadge } from "../StatusBadge";
import { modeLabel, sessionMode, type MonitorSession } from "./proctoringMode";
import { RiskMeter } from "./RiskMeter";
import { SensorBadges } from "./SensorBadges";

interface SessionsTableProps {
  sessions: MonitorSession[];
  selectedId: string | null;
  onSelect: (sessionId: string) => void;
  /** Серверное время сейчас (epoch ms): «heartbeat N секунд назад» не по часам ПК. */
  serverNow: number;
  /** Режимы участников различаются: показать режим в строке. */
  showMode?: boolean;
}

export function SessionsTable({ sessions, selectedId, onSelect, serverNow, showMode = false }: SessionsTableProps) {
  const { t, i18n } = useTranslation();
  if (sessions.length === 0) return <EmptyState compact text={t("monitoring.noSessions")} />;
  return (
    <table className="sessions-table">
      <thead>
        <tr>
          <th scope="col">{t("monitoring.colStudent")}</th>
          <th scope="col">{t("monitoring.colStatus")}</th>
          <th scope="col">{t("monitoring.colRisk")}</th>
          <th scope="col">{t("monitoring.sensors.title")}</th>
          <th scope="col">{t("monitoring.colIncidents")}</th>
          <th scope="col">{t("monitoring.colHeartbeat")}</th>
          <th scope="col">{t("monitoring.colActions")}</th>
        </tr>
      </thead>
      <tbody>
        {sessions.map((session) => {
          const selected = session.id === selectedId;
          return (
            <tr key={session.id} className={selected ? "selected" : ""} aria-current={selected ? "true" : undefined}>
              <td>
                <b>
                  {selected && (
                    <span className="selected-marker" aria-hidden="true">
                      ▶{" "}
                    </span>
                  )}
                  {session.student_name}
                </b>
                <small>{session.started_at ? formatDateTime(session.started_at, i18n.language) : t("common.empty")}</small>
              </td>
              <td>
                <StatusBadge kind="session" value={String(session.status)} />
                {showMode && <small>{t("monitoring.mode.label", { mode: modeLabel(t, sessionMode(session)) })}</small>}
              </td>
              <td>
                <RiskMeter score={session.risk_score} />
              </td>
              <td>
                <SensorBadges session={session} compact />
              </td>
              <td>
                {session.open_incidents}
                {(session.escalated_incidents ?? 0) > 0 && (
                  <span className="badge warning inline-badge">
                    <span aria-hidden="true">▲</span> {t("monitoring.escalatedCount", { count: session.escalated_incidents })}
                  </span>
                )}
              </td>
              <td title={session.last_heartbeat_at ? formatDateTime(session.last_heartbeat_at, i18n.language) : undefined}>
                {session.last_heartbeat_at ? formatRelativeSeconds(session.last_heartbeat_at, serverNow, i18n.language) : t("common.empty")}
              </td>
              <td>
                <button type="button" className="secondary small" aria-pressed={selected} onClick={() => onSelect(session.id)}>
                  {selected ? t("monitoring.selected") : t("monitoring.openSession")}
                  <span className="sr-only"> {session.student_name}</span>
                </button>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
