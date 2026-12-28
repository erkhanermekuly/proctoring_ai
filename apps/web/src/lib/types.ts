/** REST response shapes from docs/api/contracts.md and apps/api/app/schemas.py. */
import type { DeliveryExam, LastSession, StartBlockedReason, StudentExam } from "./types/delivery";

export type SessionStatus =
  | "CREATED"
  | "SYSTEM_CHECK"
  | "IDENTITY_CHECK"
  | "READY"
  | "IN_PROGRESS"
  | "TEMP_OFFLINE"
  | "SUBMITTING"
  | "COMPLETED"
  | "TERMINATED";

export type QuestionType =
  | "SINGLE_CHOICE"
  | "MULTIPLE_CHOICE"
  | "TRUE_FALSE"
  | "SHORT_TEXT"
  | "ESSAY"
  | "NUMERIC"
  | "MATCHING"
  | "ORDERING"
  | "FILL_IN_THE_BLANK"
  | "IMAGE_FILE";

export const QUESTION_TYPES: QuestionType[] = [
  "SINGLE_CHOICE",
  "MULTIPLE_CHOICE",
  "TRUE_FALSE",
  "SHORT_TEXT",
  "ESSAY",
  "NUMERIC",
  "MATCHING",
  "ORDERING",
  "FILL_IN_THE_BLANK",
  "IMAGE_FILE",
];

export interface AnswerOption {
  id: string;
  text: string;
  position: number;
}

/** Вложение вопроса; `url` — короткоживущая ссылка /api/v1/media/<token>. */
export interface QuestionAttachment {
  id: string;
  filename: string;
  media_type: string;
  url?: string | null;
}

export interface Question {
  id: string;
  bank_id?: string;
  question_type: QuestionType | string;
  prompt: string;
  content_json: Record<string, unknown> | null;
  points: number;
  difficulty?: string | null;
  tags_json?: string[] | null;
  options: AnswerOption[];
  attachments?: QuestionAttachment[];
}

export interface ExamSummary {
  id: string;
  title: string;
  description: string | null;
  status: "DRAFT" | "PUBLISHED" | "ARCHIVED" | string;
  starts_at: string;
  ends_at: string;
  duration_minutes: number;
  max_attempts: number;
  consent_version: string;
  requires_camera: boolean;
  requires_microphone: boolean;
  requires_screen_share: boolean;
  requires_identity_check: boolean;
  created_at?: string;
  allowed_materials?: string | null;
  results_visibility?: ResultsVisibility;
  policy_id?: string | null;
  /** The exam's own proctoring rules; null/absent — the policy applies. */
  proctoring?: ExamProctoringRules | null;
  questions_per_attempt?: number | null;
  /** Exam by subject: all active questions of this bank are in the exam automatically. */
  question_bank_id?: string | null;
  created_by?: string;
  randomize_questions?: boolean;
  randomize_options?: boolean;
  updated_at?: string | null;
  /** Staff responses only: number of questions and whether the viewer may manage the exam. */
  question_count?: number | null;
  can_manage?: boolean | null;
}

export type ResultsVisibility = "HIDDEN" | "AFTER_GRADING" | "IMMEDIATE";

export type ProctoringMode = "MANUAL" | "HYBRID" | "FULL_AI" | "RECORDED_REVIEW";

export interface DetectorFlags {
  face: boolean;
  objects: boolean;
  audio: boolean;
  head_pose: boolean;
  browser: boolean;
}

export type RiskProfile = "LOW" | "BALANCED" | "STRICT" | "CUSTOM";

export type OfflineAction = "CONTINUE" | "PAUSE" | "TERMINATE";

/**
 * `exams.proctoring` (session_rules.ExamProctoringRules): the exam's own proctoring rules —
 * the policy's fields except the retention period, plus mode and risk profile. null — the
 * policy (the exam's version or the organisation's active one) applies.
 */
export interface ExamProctoringRules {
  disable_ai?: boolean;
  mode: ProctoringMode;
  risk_profile: RiskProfile;
  detectors: DetectorFlags;
  require_fullscreen: boolean;
  allow_copy_paste: boolean;
  offline_action: OfflineAction;
  offline_terminate_minutes: number;
  /** CUSTOM profile only: signal → weight (0–1) over the rule defaults. */
  risk_weights: Record<string, number>;
}

/** Блок `proctoring` в GET /sessions/{id}: итоговые настройки клиента для этой попытки. */
export interface ProctoringSettings {
  /** Замороженная политика обработки попытки (proctoring/sessionPolicy.ts). */
  processing_profile?: string;
  policy_version?: string | null;
  config_hash?: string | null;
  monitoring?: {
    events: Record<string, boolean>;
    alerts: Record<string, boolean>;
    delay: Record<string, number>;
    clearMs: number;
    objectConfidence: number;
    minQuality: number;
  };
  mode: ProctoringMode | string;
  detectors: DetectorFlags;
  require_fullscreen: boolean;
  allow_copy_paste: boolean;
  /** Long offline (ТЗ §23): PAUSE — the attempt's time stops while there is no connection. */
  offline_action?: "CONTINUE" | "PAUSE" | "TERMINATE";
  /** TERMINATE only: minutes without connection before the attempt is closed. */
  offline_terminate_minutes?: number | null;
  /** The whole attempt is recorded (camera + microphone) in segments for the review. */
  full_recording?: boolean;
  recording_video_bps?: number | null;
}

export interface Exam extends ExamSummary {
  randomize_questions?: boolean;
  randomize_options?: boolean;
  questions: Question[];
}

export interface ActiveSession {
  id: string;
  status: SessionStatus | string;
  attempt_number?: number | null;
  server_deadline: string | null;
  started_at: string | null;
}

/** GET /me/assignments (сдача экзамена, F2b). */
export interface Assignment {
  id: string;
  exam: StudentExam;
  attempts_used: number;
  active_session: ActiveSession | null;
  /** Последняя завершённая попытка; баллы — по правилам видимости результатов. */
  last_session?: LastSession | null;
  can_start: boolean;
  start_blocked_reason?: StartBlockedReason | null;
  /** Приспособление: дополнительное время к длительности, минуты. */
  extra_time_minutes?: number;
  server_time?: string;
}

export interface Session {
  id: string;
  exam_id: string;
  assignment_id: string;
  student_id: string;
  attempt_number: number;
  status: SessionStatus | string;
  server_deadline: string | null;
  started_at: string | null;
  submitted_at: string | null;
  score_earned: number | null;
  score_possible: number | null;
  grading_status: string | null;
  /** Эпизоды попытки ещё проверяет проктор; балл это не задерживает. */
  awaiting_proctor_review?: boolean;
  created_at: string;
  server_time?: string;
  processing_profile?: string | null;
  policy_version?: string | null;
  config_hash?: string | null;
}

export interface AnswerRecord {
  question_id: string;
  value: unknown;
  version: number;
  server_timestamp: string;
}

/** GET /sessions/{id}: вопросы только в IN_PROGRESS/TEMP_OFFLINE, порядок — серверный. */
export interface SessionDetail extends Session {
  exam: DeliveryExam;
  answers: AnswerRecord[];
  server_time?: string;
  proctoring?: ProctoringSettings;
  extra_time_minutes?: number;
}

export type IdentityDecision = "MATCH" | "MISMATCH" | "MANUAL_REVIEW";

export interface LifecycleResponse {
  status: SessionStatus | string;
  server_time: string;
  server_deadline: string | null;
  /** Only in the answer to an identity capture: comparison with the reference face photo. */
  identity_decision?: IdentityDecision | null;
  /** Замороженная политика обработки: приходит при старте и восстановлении попытки. */
  processing_profile?: string | null;
  policy_version?: string | null;
  config_hash?: string | null;
}

export interface SyncState extends LifecycleResponse {
  last_confirmed_event_sequence: number;
  answer_versions: Record<string, number>;
}

export interface RiskFactor {
  event_type?: string;
  combination?: string[];
  /** Остаток риска из прежних версий правил без разложения по факторам. */
  carry_over?: boolean;
  strength?: number;
  /** Сглаженный вклад в итоговый score (сумма вкладов = score). */
  contribution: number;
  /** Вклад в текущем окне (до сглаживания). */
  window_contribution?: number;
  [key: string]: unknown;
}

/** Состояние устройств студента из heartbeat (см. SensorSnapshot в useProctoring). */
export interface MonitoredSensors {
  camera?: string;
  microphone?: string;
  screen?: string;
  ai?: string;
  ai_engine?: string | null;
  fps?: number | null;
  fullscreen?: boolean;
  visible?: boolean;
}

export type IdentityStatus = "NONE" | "CAPTURED" | "VERIFIED" | "REJECTED";

export interface MonitoredSession {
  id: string;
  student_id: string;
  student_name: string;
  attempt_number?: number;
  status: SessionStatus | string;
  started_at: string | null;
  server_deadline: string | null;
  submitted_at: string | null;
  /** null — риск ещё не рассчитывался («нет данных»), а не нулевой риск. */
  risk_score: number | null;
  risk_profile: string | null;
  open_incidents: number;
  technical_incidents?: number;
  escalated_incidents?: number;
  last_heartbeat_at: string | null;
  grading_status?: string | null;
  sensors?: MonitoredSensors | null;
  sensor_updated_at?: string | null;
  identity_status?: IdentityStatus | string | null;
  /** Кто подтвердил личность (monitoring.identitySource) и когда. */
  identity_source?: string | null;
  identity_verified_at?: string | null;
  /** HYBRID_IDENTITY: сверка на устройстве прервалась, сотруднику нужно сверить документ. */
  identity_recheck_needed?: boolean;
  termination_reason?: string | null;
  /** Proctoring mode from the session's policy snapshot (MANUAL, HYBRID, FULL_AI, RECORDED_REVIEW). */
  proctoring_mode?: ProctoringMode | string | null;
  /** Замороженный профиль обработки попытки: LOCAL_ONLY — фото и видео студента серверу не передаются. */
  processing_profile?: string | null;
}

export interface IncidentEvent {
  id: string;
  event_type: string;
  severity: string;
  started_at: string;
  ended_at: string | null;
  confidence: number | null;
  quality_score: number | null;
  model_version?: string | null;
  sequence_number?: number | null;
  source?: string | null;
  payload?: Record<string, unknown> | null;
}

export type IncidentKind = "AUTO" | "MANUAL" | "TECHNICAL";

export interface Incident {
  id: string;
  session_id: string;
  status: string;
  severity: string;
  /** Англоязычный запасной заголовок; UI локализует по primary_event_type. */
  title: string;
  started_at: string;
  ended_at: string;
  event_count: number;
  events: IncidentEvent[];
  created_at: string;
  updated_at: string;
  primary_event_type?: string | null;
  kind?: IncidentKind | string;
  /** Можно вынести решение (NEEDS_REVIEW/INCONCLUSIVE, не TECHNICAL). */
  reviewable?: boolean;
  created_by?: string | null;
  escalated_to?: "TEACHER" | "COMMITTEE" | string | null;
  escalated_at?: string | null;
  escalation_note?: string | null;
  student_id?: string | null;
  student_name?: string | null;
  exam_id?: string | null;
  exam_title?: string | null;
}

export interface Evidence {
  id: string;
  session_id: string;
  status: string;
  media_type: string;
  codec: string;
  sha256?: string;
  size_bytes: number;
  duration_ms: number;
  started_at: string;
  ended_at: string;
  trigger_event_ids: string[];
  uploaded_at: string | null;
  expires_at: string;
}

export interface DownloadUrl {
  url: string;
  expires_at: string;
}

export interface AuditEntry {
  id: string;
  actor_id: string | null;
  actor_name?: string | null;
  actor_email?: string | null;
  action: string;
  object_type: string;
  object_id: string | null;
  old_values?: Record<string, unknown> | null;
  new_values?: Record<string, unknown> | null;
  ip_address?: string | null;
  created_at: string;
}

export interface Policy {
  id: string;
  name: string;
  version: number;
  mode: string;
  risk_profile: string;
  is_active: boolean;
  /** Нормализованные настройки: `PolicySettings` из lib/types/accounts.ts. */
  settings_json?: Record<string, unknown>;
  created_by?: string;
  created_at?: string;
}

export interface SessionReport {
  session_id: string;
  exam_id: string;
  student_id: string;
  status: string;
  started_at: string | null;
  submitted_at: string | null;
  score_earned: number | null;
  score_possible: number | null;
  /** null — no risk assessment yet (no events), not "zero risk". */
  risk_score: number | null;
  risk_profile: string | null;
  incident_counts: Record<string, number>;
  evidence_count: number;
  human_review_required: boolean;
  student_name?: string | null;
  student_email?: string | null;
  exam_title?: string | null;
  attempt_number?: number | null;
  grading_status?: string | null;
  /** Identity outcome in any profile: CAPTURED | VERIFIED | REJECTED; null — none. */
  identity_status?: string | null;
  identity_source?: string | null;
  identity_verified_at?: string | null;
  termination_reason?: string | null;
  terminated_by_name?: string | null;
}

export interface Connection {
  id: string;
  provider: string;
  name: string;
  endpoint: string;
  config?: Record<string, unknown>;
  has_secret: boolean;
  is_active: boolean;
  created_at?: string;
}

export interface HealthResponse {
  status: string;
  service?: string;
  version?: string;
  timestamp?: string;
}

export interface ReadinessResponse {
  status: "ready" | "not_ready" | string;
  dependencies: Record<string, { status: string; detail?: string | null }>;
  timestamp?: string;
}
