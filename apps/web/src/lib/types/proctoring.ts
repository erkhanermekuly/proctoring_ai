/**
 * Прокторинг (F3): лента событий, сообщения проктора, проверка личности, апелляции
 * (docs/api/contracts.md, «Прокторинг (F3)»).
 */
import type { Incident } from "../types";

export interface SessionEvent {
  id: string;
  sequence_number: number;
  event_type: string;
  source: string;
  severity: string;
  started_at: string;
  ended_at: string | null;
  confidence: number | null;
  quality_score: number | null;
  model_version: string | null;
  payload: Record<string, unknown>;
  incident_id: string | null;
  created_at: string;
}

export interface ProctorMessage {
  id: string;
  session_id: string;
  body: string;
  created_at: string;
  acknowledged_at: string | null;
  sender_id: string;
  sender_name?: string | null;
}

/** Сообщение глазами студента: без сведений об отправителе. */
export interface StudentMessage {
  id: string;
  body: string;
  created_at: string;
  acknowledged_at: string | null;
}

export interface StudentIdentityStatus {
  status: "NONE" | "CAPTURED" | "VERIFIED" | "REJECTED";
  check_id: string | null;
  recapture_required: boolean;
  reviewed_at: string | null;
  /** Comparison of the latest photo with the reference face photo. */
  decision?: "MATCH" | "MISMATCH" | "MANUAL_REVIEW" | null;
  /** IDENTITY_CHECK changes to READY once a reviewer confirms the identity by hand. */
  session_status?: string | null;
}

export interface LivenessResult {
  challenge: string;
  passed: boolean;
  duration_ms: number;
  attempts?: number;
  reason?: string;
}

/** Заголовок X-Identity-Details (base64url JSON ≤ 2 КБ). */
export interface IdentityCaptureDetails {
  liveness?: LivenessResult;
  quality?: number;
  faces?: number;
  confidence?: number;
  model_version?: string;
}

export interface SessionTerminateResult {
  session_id: string;
  status: string;
  submitted_at: string | null;
  terminated_by: string | null;
  termination_reason: string | null;
  grading_status: string | null;
}

export type AppealStatus = "OPEN" | "UPHELD" | "OVERTURNED";

export interface AppealSummary {
  id: string;
  incident_id: string;
  session_id: string;
  exam_id: string;
  exam_title: string;
  student_id: string;
  student_name: string;
  status: AppealStatus | string;
  rationale: string;
  created_at: string;
  resolved_by: string | null;
  resolved_at: string | null;
  resolution_rationale: string | null;
  incident_title: string;
  incident_severity: string;
  incident_status: string;
  primary_event_type: string | null;
}

export interface AppealReview {
  id: string;
  reviewer_id: string;
  reviewer_name: string | null;
  decision: string;
  rationale: string;
  previous_status: string;
  created_at: string;
}

export interface AppealEvidence {
  id: string;
  media_type: string;
  codec: string;
  duration_ms: number;
  size_bytes: number;
  started_at: string;
  ended_at: string;
  status: string;
  url: string | null;
  url_expires_at: string | null;
}

export interface AppealDetail extends AppealSummary {
  incident: Incident;
  reviews: AppealReview[];
  evidence: AppealEvidence[];
  session: {
    id: string;
    exam_id: string;
    exam_title: string;
    status: string;
    attempt_number: number;
    started_at: string | null;
    submitted_at: string | null;
  };
}

/** Инцидент глазами студента после завершения сессии. */
export interface StudentIncident {
  id: string;
  title: string;
  severity: string;
  status: string;
  started_at: string;
  ended_at: string;
  event_count: number;
  primary_event_type?: string | null;
  appeal_id?: string | null;
  appeal_status?: AppealStatus | string | null;
  appeal_rationale?: string | null;
  resolution_rationale?: string | null;
  resolved_at?: string | null;
  /** CONFIRMED without an appeal: the appeal can be filed until this moment (= evidence retention). */
  appeal_until?: string | null;
}

export interface StudentAppeal {
  id: string;
  incident_id: string;
  session_id: string;
  exam_id: string;
  exam_title: string;
  incident_title: string;
  primary_event_type: string | null;
  status: AppealStatus | string;
  rationale: string;
  created_at: string;
  resolved_at: string | null;
  resolution_rationale: string | null;
}
