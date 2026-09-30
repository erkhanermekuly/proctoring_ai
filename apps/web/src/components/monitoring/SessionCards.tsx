import { useTranslation } from "react-i18next";

import { EmptyState } from "../EmptyState";
import { StatusBadge } from "../StatusBadge";
import { modeLabel, sessionMode, type MonitorSession } from "./proctoringMode";
import { RiskMeter } from "./RiskMeter";
import { SensorBadges } from "./SensorBadges";

interface SessionCardsProps {
  sessions: MonitorSession[];
  selectedId: string | null;
  onSelect: (sessionId: string) => void;
  /** Режимы участников различаются: показать режим в карточке. */
  showMode?: boolean;
}

/** Карточки участников: риск, устройства, личность, инциденты (ТЗ §9). */
export function SessionCards({ sessions, selectedId, onSelect, showMode = false }: SessionCardsProps) {
  const { t } = useTranslation();
  if (sessions.length === 0) return <EmptyState compact text={t("monitoring.noSessions")} />;
  return (
    <ul className="session-cards">
      {sessions.map((session) => {
        const selected = session.id === selectedId;
        return (
          <li key={session.id} className={`session-card${selected ? " selected" : ""}`} aria-current={selected ? "true" : undefined}>
            <div className="session-card-head">
              <b>{session.student_name}</b>
              <StatusBadge kind="session" value={String(session.status)} />
            </div>
            <RiskMeter score={session.risk_score} />
            <SensorBadges session={session} />
            {showMode && <p className="muted small">{t("monitoring.mode.label", { mode: modeLabel(t, sessionMode(session)) })}</p>}
            <p className="muted small">
              {t("monitoring.cardIncidents", { open: session.open_incidents, technical: session.technical_incidents ?? 0 })}
            </p>
            <button type="button" className="secondary small" aria-pressed={selected} onClick={() => onSelect(session.id)}>
              {selected ? t("monitoring.selected") : t("monitoring.openSession")}
              <span className="sr-only"> {session.student_name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
