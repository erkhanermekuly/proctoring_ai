import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { ApiError, api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { useSessionSocket } from "../../hooks/useSessionSocket";
import { useReconnectEffect } from "../../hooks/useReconnectEffect";
import { parseLiveSignal, type LiveSignal } from "../../lib/liveView";
import type { SocketMessage } from "../../lib/sessionSocket";
import type { Evidence, Incident, MonitoredSensors, SessionRisk } from "../../lib/types";
import { requestSignal } from "../../proctoring/net";
import { Alert } from "../Alert";
import { StatusBadge } from "../StatusBadge";
import { EvidenceList } from "./EvidenceList";
import { IdentityChecks } from "./IdentityChecks";
import { terminationReasonText } from "./incidentText";
import { IncidentQueue } from "./IncidentQueue";
import { IncidentReviewForm } from "./IncidentReviewForm";
import { ManualIncidentForm } from "./ManualIncidentForm";
import { MessagePanel } from "./MessagePanel";
import { OPEN_SESSION_STATUSES, awaitingRecordedReview, modeLabel, sessionMode, type MonitorSession } from "./proctoringMode";
import { RiskFactors } from "./RiskFactors";
import { SensorBadges } from "./SensorBadges";
import { LiveView } from "./live/LiveView";
import { scrollBehavior } from "./live/scroll";
import { SessionTimeline } from "./SessionTimeline";
import { TerminateControl } from "./TerminateControl";

interface SessionPanelProps {
  session: MonitorSession;
  canReviewIdentity: boolean;
  canControl: boolean;
  /** Called when incidents change so that the global queue and the table refresh. */
  onIncidentsChanged: () => void;
  onSessionPatch: (sessionId: string, patch: Partial<MonitorSession>) => void;
  /**
   * Быстрое действие с плитки монитора: прокрутить к форме сообщения / ручного инцидента или
   * открыть подтверждение завершения. `nonce` меняется при каждом нажатии.
   */
  focusRequest?: PanelFocusRequest | null;
}

export type PanelFocusTarget = "watch" | "message" | "manual" | "terminate";
export interface PanelFocusRequest {
  /** Попытка, для которой нажато действие: панель другой попытки запрос игнорирует. */
  sessionId: string;
  target: PanelFocusTarget;
  nonce: number;
}

const EVIDENCE_RELOAD_MS = 20_000;
/** Живой просмотр камеры возможен только у идущей попытки. */
const RUNNING_STATUSES = new Set(["IN_PROGRESS", "TEMP_OFFLINE"]);

export function SessionPanel({ session, canReviewIdentity, canControl, onIncidentsChanged, onSessionPatch, focusRequest = null }: SessionPanelProps) {
  const { t } = useTranslation();
  const sessionId = session.id;
  const [selectedIncident, setSelectedIncident] = useState<string | null>(null);
  const [timelineVersion, setTimelineVersion] = useState(0);
  const [messagesVersion, setMessagesVersion] = useState(0);
  const [identityVersion, setIdentityVersion] = useState(0);
  const lastEvidenceReload = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const liveSignalHandler = useRef<((signal: LiveSignal) => void) | null>(null);

  const risk = useAsyncData(
    async (signal) => {
      try {
        return await api<SessionRisk>(`/sessions/${sessionId}/risk`, { signal: requestSignal(undefined, signal) });
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 404) return null;
        throw cause;
      }
    },
    [sessionId],
  );
  const incidents = useAsyncData(
    (signal) => api<Incident[]>(`/sessions/${sessionId}/incidents`, { signal: requestSignal(undefined, signal) }),
    [sessionId],
  );
  const evidence = useAsyncData(
    (signal) => api<Evidence[]>(`/sessions/${sessionId}/evidence`, { signal: requestSignal(undefined, signal) }),
    [sessionId],
  );
  const { reload: reloadRisk } = risk;
  const { reload: reloadIncidents } = incidents;
  const { reload: reloadEvidence } = evidence;

  // Список evidence аудируется на сервере: перечитывается не чаще раза в 20 с.
  const refreshEvidence = useCallback(() => {
    if (Date.now() - lastEvidenceReload.current < EVIDENCE_RELOAD_MS) return;
    lastEvidenceReload.current = Date.now();
    reloadEvidence();
  }, [reloadEvidence]);

  useEffect(() => {
    lastEvidenceReload.current = Date.now();
  }, [sessionId]);

  const onMessage = useCallback(
    (message: SocketMessage) => {
      const payload = message.payload ?? {};
      switch (message.type) {
        case "risk.updated":
          reloadRisk();
          setTimelineVersion((value) => value + 1);
          break;
        case "incident.created":
        case "incident.updated":
        case "incident.reviewed":
        case "incident.escalated":
        case "incident.appealed":
        case "incident.resolved":
          reloadIncidents();
          refreshEvidence();
          onIncidentsChanged();
          break;
        case "session.status":
        case "session.terminated": {
          const status = typeof payload.status === "string" ? payload.status : message.type === "session.terminated" ? "TERMINATED" : null;
          if (status) onSessionPatch(sessionId, { status });
          break;
        }
        case "sensor.status":
          onSessionPatch(sessionId, {
            sensors: (payload.sensors as MonitoredSensors | undefined) ?? null,
            sensor_updated_at: typeof payload.updated_at === "string" ? payload.updated_at : null,
          });
          break;
        case "proctor.message":
        case "proctor.message.acknowledged":
          setMessagesVersion((value) => value + 1);
          break;
        case "live.signal": {
          const signal = parseLiveSignal(message.payload);
          if (signal) liveSignalHandler.current?.(signal);
          break;
        }
        case "identity.captured":
        case "identity.reviewed":
          setIdentityVersion((value) => value + 1);
          onIncidentsChanged();
          break;
        default:
          break;
      }
    },
    [reloadRisk, reloadIncidents, refreshEvidence, onIncidentsChanged, onSessionPatch, sessionId],
  );
  const socketStatus = useSessionSocket(sessionId, onMessage);
  // События, пропущенные во время разрыва WS (он закрывается и при истечении access-токена),
  // сервер не повторяет: после переподключения панель перечитывает всё по REST.
  useReconnectEffect(socketStatus, () => {
    reloadRisk();
    reloadIncidents();
    refreshEvidence();
    setMessagesVersion((value) => value + 1);
    setIdentityVersion((value) => value + 1);
    setTimelineVersion((value) => value + 1);
    onIncidentsChanged();
  });

  const all = useMemo(() => incidents.data ?? [], [incidents.data]);
  const academic = useMemo(() => all.filter((item) => item.kind !== "TECHNICAL"), [all]);
  const technical = useMemo(() => all.filter((item) => item.kind === "TECHNICAL"), [all]);
  const current = selectedIncident ? all.find((item) => item.id === selectedIncident) ?? null : null;
  const active = OPEN_SESSION_STATUSES.has(String(session.status));
  // «Проверка по записи»: пока попытка идёт, живых действий нет, решения — после экзамена.
  const recordedReview = awaitingRecordedReview(session);
  const liveControl = canControl && !recordedReview;
  const liveKey = socketStatus === "open" ? "connected" : socketStatus === "connecting" ? "connecting" : socketStatus === "unauthorized" ? "unauthorized" : "disconnected";

  const ownFocusRequest = focusRequest?.sessionId === sessionId ? focusRequest : null;
  useEffect(() => {
    const root = rootRef.current;
    if (!ownFocusRequest || !root) return;
    const focusRequest = ownFocusRequest;
    const section = root.querySelector<HTMLElement>(`[data-live-section="${focusRequest.target}"]`);
    const control = root.querySelector<HTMLElement>(`[data-live-focus="${focusRequest.target}"]`);
    (section ?? control ?? root).scrollIntoView({ block: "start", behavior: scrollBehavior() });
    if (control && focusRequest.target === "terminate") control.click();
    else control?.focus({ preventScroll: true });
  }, [ownFocusRequest]);

  const changed = () => {
    reloadIncidents();
    setTimelineVersion((value) => value + 1);
    onIncidentsChanged();
  };

  return (
    <div className="session-panel" ref={rootRef}>
      <div className="card-heading panel-heading">
        <div>
          <h2>{t("monitoring.selectedSessionOf", { name: session.student_name })}</h2>
          <p>
            <StatusBadge kind="session" value={String(session.status)} /> · <code>{session.id}</code> ·{" "}
            <span className="muted">{t("monitoring.mode.label", { mode: modeLabel(t, sessionMode(session)) })}</span>
            {session.termination_reason && (
              <span className="muted"> · {t("monitoring.terminationReason", { reason: terminationReasonText(t, session.termination_reason) })}</span>
            )}
          </p>
        </div>
        <span className={`live-chip ${socketStatus}`} role="status">
          <span aria-hidden="true">{socketStatus === "open" ? "●" : "○"}</span> {t(`monitoring.live.${liveKey}`)}
        </span>
      </div>
      <SensorBadges session={session} />
      {recordedReview && <Alert tone="info">{t("monitoring.mode.recordedNote")}</Alert>}
      {/* Живые действия и личность — первыми: это то, что нужно проктору во время экзамена. */}
      {liveControl && RUNNING_STATUSES.has(String(session.status)) && (
        <LiveView
          sessionId={sessionId}
          studentName={session.student_name}
          socketOpen={socketStatus === "open"}
          signalHandler={liveSignalHandler}
          autoStartNonce={ownFocusRequest?.target === "watch" ? ownFocusRequest.nonce : undefined}
        />
      )}
      <MessagePanel sessionId={sessionId} canSend={liveControl} active={active} version={messagesVersion} />
      {liveControl && (
        <section className="content-card control-card">
          <h3>{t("monitoring.control.title")}</h3>
          <ManualIncidentForm sessionId={sessionId} onCreated={changed} />
          {active && (
            <TerminateControl
              sessionId={sessionId}
              studentName={session.student_name}
              onTerminated={() => {
                onSessionPatch(sessionId, { status: "TERMINATED" });
                onIncidentsChanged();
              }}
            />
          )}
        </section>
      )}
      <IdentityChecks sessionId={sessionId} allowed={canReviewIdentity} version={identityVersion} onChanged={onIncidentsChanged} />
      <div className="review-grid">
        <RiskFactors risk={risk.data ?? null} loading={risk.loading} />
        <IncidentQueue title={t("monitoring.sessionIncidents")} incidents={academic} selectedId={current?.id ?? null} onSelect={(item) => setSelectedIncident(item.id)} />
      </div>
      {current && <IncidentReviewForm key={current.id} incident={current} canControl={canControl} reviewAfterExam={recordedReview} onReviewed={changed} />}
      {technical.length > 0 && (
        <IncidentQueue
          title={t("monitoring.technicalList")}
          hint={t("monitoring.technicalHint")}
          incidents={technical}
          selectedId={current?.id ?? null}
          onSelect={(item) => setSelectedIncident(item.id)}
        />
      )}
      <SessionTimeline sessionId={sessionId} version={timelineVersion} />
      <EvidenceList sessionId={sessionId} items={evidence.data ?? []} />
    </div>
  );
}
