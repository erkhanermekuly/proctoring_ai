import { useTranslation } from "react-i18next";

import { formatDateTime, formatRelativeSeconds } from "../../lib/format";
import { EmptyState } from "../EmptyState";
import { liveState } from "./live/liveModel";
import { modeLabel, sessionMode, type MonitorSession } from "./proctoringMode";

interface SessionsTableProps {
  sessions: MonitorSession[];
  /** Открыть разбор попытки (экран «Разбор сессий»). */
  onOpen: (sessionId: string) => void;
  /** Серверное время сейчас (epoch ms): «heartbeat N секунд назад» не по часам ПК. */
  serverNow: number;
  /** Режимы участников различаются: показать режим в строке. */
  showMode?: boolean;
}

/**
 * Участники экзамена: студент, статус и последний сигнал связи. Без цветных шкал и значков —
 * риск, запись и инциденты смотрят на экране «Разбор сессий» («Открыть»). Статус — словом и
 * точкой: акцентной у идущей попытки, серой у остальных.
 */
export function SessionsTable({ sessions, onOpen, serverNow, showMode = false }: SessionsTableProps) {
  const { t, i18n } = useTranslation();
  if (sessions.length === 0) return <EmptyState compact text={t("monitoring.noSessions")} />;
  return (
    <table className="sessions-table">
      <thead>
        <tr>
          <th scope="col">{t("monitoring.colStudent")}</th>
          <th scope="col">{t("monitoring.colStatus")}</th>
          <th scope="col">{t("monitoring.colHeartbeat")}</th>
          <th scope="col" className="sessions-actions">
            <span className="sr-only">{t("monitoring.colActions")}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {sessions.map((session) => {
          return (
            <tr key={session.id}>
              <td>
                <b>{session.student_name}</b>
                <small>{session.started_at ? formatDateTime(session.started_at, i18n.language) : t("common.empty")}</small>
              </td>
              <td>
                <span className={`session-state state-${liveState(session)}`}>
                  <span className="session-state-dot" aria-hidden="true" />
                  {t(`sessionStatus.${String(session.status)}`, { defaultValue: String(session.status) })}
                </span>
                {showMode && <small>{t("monitoring.mode.label", { mode: modeLabel(t, sessionMode(session)) })}</small>}
              </td>
              <td title={session.last_heartbeat_at ? formatDateTime(session.last_heartbeat_at, i18n.language) : undefined}>
                {session.last_heartbeat_at ? formatRelativeSeconds(session.last_heartbeat_at, serverNow, i18n.language) : t("common.empty")}
              </td>
              <td className="sessions-actions">
                <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => onOpen(session.id)} data-session-id={session.id}>
                  {t("monitoring.openSession")}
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
