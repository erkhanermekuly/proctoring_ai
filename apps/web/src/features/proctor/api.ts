import { api } from '@/shared/api/client';
import type { RiskExplanationData } from '@/shared/ui/RiskExplanation';
import type { TimelineItem as SharedTimelineItem } from '@/shared/ui/SessionTimeline';

export interface ProctorExam { id: string; title: string; status: string; proctoring_mode: string; window_start: string | null; window_end: string | null; duration_minutes: number; sessions_total: number; sessions_active: number; sessions_offline: number; sessions_completed: number; high_risk: number; open_incidents: number; live_video_allowed: boolean; screen_monitoring: boolean }
export interface LastEvent { id: string; event_type: string; severity: string; is_technical: boolean; started_at: string; ended_at: string | null; incident_id: string | null }
export interface Participant {
  session_id: string; exam_id: string; user: { id: string; full_name: string; student_id: string | null }; status: string; identity_status: string; proctoring_mode: string; started_at: string | null; deadline_at: string | null;
  sensor_status: Record<string, unknown> | null; risk: { score: number; level: string; academic_score: number; technical_score: number; top_factors: { signal: string; contribution: number }[] }; incident_counts: Record<string, number>;
  last_events: LastEvent[]; last_heartbeat_at: string | null; offline: boolean; offline_since: string | null; reconnect_count: number; live_video_allowed: boolean; screen_monitoring: boolean; ai_fallback: boolean;
}
export interface Incident {
  id: string; session_id: string; exam_id: string; incident_type: string; family: string | null; status: string; severity: string; base_severity: string | null; is_technical: boolean; escalated: boolean; started_at: string; ended_at: string | null;
  summary: string | null; factors: { event_types?: Record<string, number>; co_occurring_families?: string[]; signals?: string[]; comment?: string } | null; risk_contribution: number; max_confidence: number | null; mean_quality: number | null; source: string;
  escalated_to: string | null; last_decision: string | null; last_reviewed_at: string | null; evidence_expected: boolean; created_at: string;
}
export interface IncidentReview { id: string; reviewer_id: string; reviewer_role: string | null; decision: string; previous_status: string; new_status: string; comment: string | null; created_at: string }
export interface MediaBrief { id: string; media_kind: string; status: string; started_at: string | null; ended_at: string | null; trigger_at: string | null; duration_ms: number | null; size_bytes: number | null; codec: string | null; sha256_verified: boolean; content_type: string | null }
export interface MediaFull extends MediaBrief { session_id: string | null; incident_id: string | null; exam_id: string | null; sha256: string | null; pre_seconds: number | null; post_seconds: number | null; encrypted_client_side: boolean; legal_hold: boolean; retention_until: string | null; uploaded_at: string | null; meta: Record<string, unknown> | null }
export interface EventOut { id: string; event_type: string; source: string; detector: string | null; started_at: string; ended_at: string | null; confidence: number; quality_score: number; severity: string; is_technical: boolean; model_version: string | null; payload: Record<string, unknown> | null }
export interface IncidentDetail extends Incident { events: EventOut[]; reviews: IncidentReview[]; media: MediaBrief[]; student: { id: string; full_name: string; student_id: string | null } | null; session_status: string | null }
export interface RiskFactor { signal: string; s: number; q: number; w: number; contribution: number; event_ids?: string[] }
/** Ответ GET /sessions/{id}/risk — совместим с общим компонентом объяснения риска (ТЗ §15). */
export interface RiskExplanation extends Omit<RiskExplanationData, 'contributions' | 'technical' | 'unconfirmed' | 'interactions' | 'profile'> {
  contributions: RiskFactor[];
  technical: RiskFactor[];
  unconfirmed: RiskFactor[];
  interactions: { signals: string[]; gamma: number; contribution: number }[];
  profile: { id: string; version: string; rule_version: string; name: string } & Record<string, unknown>;
}
export interface SessionCard { participant: Participant; exam: { id: string; title: string; proctoring_mode: string; duration_minutes: number; allowed_materials: string[] | null; rules_text: string | null }; risk: { score: number; peak_score: number; level: string; profile_version: string | null; rule_version: string | null } | null; incidents: Incident[]; messages: { id: string; kind: string; text: string; created_at: string; read_at: string | null }[]; identity_checks: { id: string; check_type: string; result: string; confidence: number | null; quality_score: number | null; created_at: string }[]; media_count: number; server_time: string }
/** Элемент общей временной шкалы сессии (совместим с shared/ui/SessionTimeline). */
export type TimelineItem = SharedTimelineItem;
export interface Appeal { id: string; session_id: string; incident_id: string | null; student_id: string; reason: string; status: string; decision_comment: string | null; created_at: string }

export const proctorApi = {
  exams: () => api.get<ProctorExam[]>('/proctor/exams'),
  live: (examId: string, q: Record<string, string | boolean | undefined>) => api.get<{ exam_id: string; server_time: string; total: number; participants: Participant[] }>('/proctor/live', { query: { exam_id: examId, ...q } }),
  card: (sid: string) => api.get<SessionCard>(`/proctor/sessions/${sid}`),
  message: (sid: string, body: { kind: string; text?: string; template?: string }) => api.post(`/proctor/sessions/${sid}/message`, body),
  templates: () => api.get<Record<string, Record<string, string>>>('/proctor/message-templates'),
  terminate: (sid: string, reason: string) => api.post(`/proctor/sessions/${sid}/terminate`, { reason }),
  manualIncident: (sid: string, body: { severity: string; comment: string; observed_type?: string | null }) => api.post<Incident>(`/sessions/${sid}/incidents`, body),
  sessionIncidents: (sid: string) => api.get<Incident[]>(`/sessions/${sid}/incidents`),
  incidents: (q: Record<string, string | boolean | number | undefined>) => api.get<{ items: Incident[]; total: number }>('/incidents', { query: q }),
  incident: (id: string) => api.get<IncidentDetail>(`/incidents/${id}`),
  review: (id: string, body: { decision: string; comment?: string; severity_override?: string | null }) => api.patch<Incident>(`/incidents/${id}/review`, body),
  escalate: (id: string, body: { to: string; comment?: string }) => api.post<Incident>(`/incidents/${id}/escalate`, body),
  resolve: (id: string, comment?: string) => api.post<Incident>(`/incidents/${id}/resolve`, { comment }),
  risk: (sid: string) => api.get<RiskExplanation>(`/sessions/${sid}/risk`),
  timeline: (sid: string) => api.get<{ items: TimelineItem[] }>(`/sessions/${sid}/timeline`),
  media: (mediaId: string) => api.get<MediaFull>(`/media/${mediaId}`),
  download: (mediaId: string, mode: 'view' | 'download' = 'view') => api.get<{ url: string; expires_in: number; content_type: string | null; sha256: string | null }>(`/media/${mediaId}/download`, { query: { mode } }),
  identityOverride: (sid: string, verified: boolean, comment: string) => api.post(`/sessions/${sid}/identity/override`, { verified, comment }),
  appeals: (q: Record<string, string | undefined>) => api.get<{ items: Appeal[]; total: number }>('/appeals', { query: q }),
  appeal: (id: string) => api.get<Appeal & { exam_title: string; student: { full_name: string; student_id: string | null }; incident: { id: string; type: string; severity: string; status: string; summary: string | null } | null }>(`/appeals/${id}`),
  decideAppeal: (id: string, body: { status: string; decision_comment?: string }) => api.patch<Appeal>(`/appeals/${id}`, body),
  eventCatalog: () => api.get<{ events: { type: string; category: string; severity: string }[] }>('/ai/catalog').catch(() => null),
};
