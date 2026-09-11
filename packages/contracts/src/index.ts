/**
 * Общие контракты платформы прокторинга.
 * Источник требований: ТЗ §18 (WebSocket), §34 (каталог событий), §35 (lifecycle).
 */
import eventsCatalog from '../events.json';
import statesCatalog from '../states.json';

export type Severity = 'low' | 'medium' | 'high';
export type EventCategory = 'academic' | 'technical';
export type EventSource = 'client_ai' | 'client_browser' | 'client_sensor' | 'server' | 'proctor';

export type EventType =
  | 'FACE_MISSING'
  | 'MULTIPLE_FACES'
  | 'IDENTITY_MISMATCH'
  | 'HEAD_AWAY'
  | 'GAZE_AWAY'
  | 'PHONE_DETECTED'
  | 'BOOK_PAPER_DETECTED'
  | 'SECOND_DEVICE_DETECTED'
  | 'HEADPHONES_DETECTED'
  | 'VOICE_ACTIVITY'
  | 'MULTIPLE_SPEAKERS'
  | 'TAB_HIDDEN'
  | 'WINDOW_BLUR'
  | 'FULLSCREEN_EXIT'
  | 'SCREEN_SHARE_STOP'
  | 'SCREEN_TRACK_ENDED'
  | 'COPY_PASTE'
  | 'CAMERA_LOST'
  | 'MIC_LOST'
  | 'NETWORK_LOST'
  | 'SCENE_QUALITY_LOW'
  | 'PROCTOR_MANUAL';

export interface EventDefinition {
  type: EventType;
  signal: string;
  category: EventCategory;
  severity: Severity;
  severity_range: Severity[];
  source: EventSource;
  detector: string;
  family: string;
  description_ru: string;
  spec: string;
}

export const EVENT_CATALOG_VERSION: string = eventsCatalog.version;
export const EVENTS: EventDefinition[] = eventsCatalog.events as EventDefinition[];
export const EVENT_BY_TYPE: Record<string, EventDefinition> = Object.fromEntries(EVENTS.map((e) => [e.type, e]));
export const EVENT_FAMILIES: Record<string, string[]> = eventsCatalog.families;

export function isTechnicalEvent(type: EventType): boolean {
  return EVENT_BY_TYPE[type]?.category === 'technical';
}

export type SessionStatus =
  | 'CREATED'
  | 'SYSTEM_CHECK'
  | 'IDENTITY_CHECK'
  | 'READY'
  | 'IN_PROGRESS'
  | 'TEMP_OFFLINE'
  | 'SUBMITTING'
  | 'COMPLETED'
  | 'TERMINATED';

export type IncidentStatus =
  | 'NEW'
  | 'AUTO_GROUPED'
  | 'NEEDS_REVIEW'
  | 'CONFIRMED'
  | 'REJECTED'
  | 'INCONCLUSIVE'
  | 'APPEALED'
  | 'RESOLVED';

export type ReviewDecision = 'CONFIRMED' | 'REJECTED' | 'INCONCLUSIVE';
export type ProctoringMode = 'MANUAL' | 'HYBRID' | 'FULL_AI' | 'RECORDED_REVIEW';
export type RiskLevel = 'low' | 'medium' | 'high';

export const SESSION_TRANSITIONS: Record<string, string[]> = statesCatalog.session.transitions;
export const INCIDENT_TRANSITIONS: Record<string, string[]> = statesCatalog.incident.transitions;

export function canTransition(machine: 'session' | 'incident', from: string, to: string): boolean {
  const map = machine === 'session' ? SESSION_TRANSITIONS : INCIDENT_TRANSITIONS;
  return (map[from] ?? []).includes(to);
}

/** Событие, формируемое клиентом (ТЗ §13: detector, model_version, confidence, quality, start/end, severity). */
export interface ClientProctoringEvent {
  client_event_id: string; // UUID, идемпотентность
  seq: number; // sequence number для offline-очереди (ТЗ §23)
  event_type: EventType;
  source: EventSource;
  detector: string;
  model_version: string | null;
  confidence: number; // 0..1
  quality_score: number; // 0..1
  severity: Severity;
  started_at: string; // ISO UTC (client clock, корректируется server offset)
  ended_at: string | null;
  payload: Record<string, unknown>;
}

export type SensorState = 'ok' | 'degraded' | 'lost' | 'off' | 'unknown';

export interface SensorStatus {
  camera: SensorState;
  mic: SensorState;
  screen_share: SensorState;
  network: SensorState;
  fullscreen: SensorState;
  ai_backend: 'webgpu' | 'webgl' | 'wasm' | 'cpu' | 'off' | 'unknown';
  ai_fps: number;
  ai_fallback: boolean;
  quality: { lighting: number; blur: number; fps: number };
}

export type WsServerEventType =
  | 'auth.ok'
  | 'session.status'
  | 'sensor.status'
  | 'risk.updated'
  | 'incident.created'
  | 'incident.reviewed'
  | 'proctor.message'
  | 'exam.time_sync'
  | 'session.terminated'
  | 'heartbeat.ack'
  | 'pong'
  | 'error'
  // live-наблюдение (ТЗ §6, §9): сигналинг WebRTC и запасной канал кадров, ретрансляция через сокет сессии
  | 'live.request'
  | 'live.offer'
  | 'live.answer'
  | 'live.ice'
  | 'live.stop'
  | 'live.denied'
  | 'live.frame';

export interface WsEnvelope<T = unknown> {
  type: WsServerEventType;
  ts: string;
  correlation_id?: string;
  session_id?: string;
  exam_id?: string;
  data: T;
}

export interface RiskFactor {
  signal: string;
  contribution: number;
  s: number;
  q: number;
  w: number;
  event_ids?: string[];
}

export interface RiskUpdatedData {
  score: number;
  level: RiskLevel;
  academic_score: number;
  technical_score: number;
  top_factors: RiskFactor[];
  profile_version: string;
  rule_version: string;
}

export interface TimeSyncData {
  server_time: string;
  deadline_at: string | null;
  remaining_seconds: number | null;
}
