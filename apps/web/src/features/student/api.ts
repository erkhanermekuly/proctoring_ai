import { api } from '@/shared/api/client';
import type { SensorStatus } from '@proctoring/contracts';

export interface ExamStudentView {
  id: string; title: string; description: string | null; instructions: string | null; rules_text: string | null; status: string;
  window_start: string | null; window_end: string | null; duration_minutes: number; max_attempts: number; attempts_used: number; attempts_left: number;
  proctoring_mode: string; allowed_materials: string[] | null; allowed_urls: string[] | null; results_visibility: string; appeals_enabled: boolean;
  requirements: Record<string, boolean | string>; question_count: number; active_session_id: string | null; can_start: boolean; reason: string | null; server_time: string;
}

export interface OptionPublic { id: string; text: string; match_key: string | null; payload: Record<string, unknown> | null }
export interface SessionQuestion { question_id: string; position: number; section_id: string; question_type: string; text: string; points: number; media_url: string | null; media_file_id: string | null; options: OptionPublic[]; config: Record<string, unknown> }
export interface AnswerState { question_id: string; answer: Record<string, unknown> | null; version: number; updated_at: string; is_final: boolean }
export interface SessionRequirements {
  require_identity: boolean; require_screen_share: boolean; require_fullscreen: boolean; require_camera: boolean; require_mic: boolean; block_copy_paste: boolean; lockdown_level: string; proctoring_mode: string;
  detectors: Record<string, boolean>; thresholds: Record<string, number>; sensitivity?: Record<string, number | boolean>; identity: Record<string, unknown>; evidence: Record<string, unknown>; offline: Record<string, unknown>; inference: Record<string, unknown>; privacy: Record<string, unknown>;
  risk_profile: Record<string, unknown>; model_versions: Record<string, string>; consent_notice_version: string | null; heartbeat_seconds: number;
}
export interface SessionOut {
  id: string; exam_id: string; exam_title: string; user_id: string; attempt_no: number; status: string; proctoring_mode: string; identity_status: string;
  started_at: string | null; deadline_at: string | null; remaining_seconds: number | null; submitted_at: string | null; completed_at: string | null; terminated_at: string | null; termination_reason: string | null;
  consent_accepted_at: string | null; consent_version: string | null; system_check: Record<string, unknown> | null; sensor_status: Record<string, unknown> | null; last_event_seq: number; reconnect_count: number; offline_seconds_total: number;
  policy_version: string | null; ai_profile_version: string | null; grading_status: string; score: number | null; max_score: number | null; requirements: SessionRequirements; questions: SessionQuestion[]; answers: AnswerState[]; server_time: string; extra_time_minutes: number;
  duration_minutes: number; exam_instructions: string | null; exam_rules_text: string | null; allowed_materials: string[] | null;
}
export interface AnswerAck { question_id: string; version: number; server_timestamp: string; accepted: boolean; duplicate?: boolean; reason?: string | null }
export interface SessionBrief { id: string; exam_id: string; attempt_no: number; status: string; started_at: string | null; deadline_at: string | null; completed_at: string | null; score: number | null; max_score: number | null; grading_status: string; created_at: string }
export interface ResultOption { id: string; text: string }
export interface ResultQuestion { question_id: string; position: number; question_type: string; text: string; max_points: number; options: ResultOption[]; config: Record<string, unknown>; answer: Record<string, unknown> | null; auto_score: number | null; manual_score: number | null; score: number | null; grading_status: string; grader_comment: string | null; correct_answer: Record<string, unknown> | null; explanation: string | null }
export interface ResultsOut { session_id: string; exam_id: string; exam_title: string; status: string; grading_status: string; score: number | null; max_score: number | null; percent: number | null; passed: boolean | null; pass_score_percent: number | null; visible: boolean; visibility_reason: string | null; released_at: string | null; started_at: string | null; completed_at: string | null; questions: ResultQuestion[]; appeals_enabled: boolean; appeal_deadline: string | null; server_time: string }
export interface IdentityResult { check: { id: string; result: string; confidence: number | null; quality_score: number | null }; identity_status: string; session_status: string; attempts: number; max_attempts: number; next_challenge: { kind: string; timeout_s: number } | null; message: string; server_time: string }

export const studentApi = {
  available: () => api.get<ExamStudentView[]>('/exams/available'),
  exam: (id: string) => api.get<ExamStudentView>(`/exams/${id}`),
  createSession: (exam_id: string, client_info: Record<string, unknown>) => api.post<SessionOut>('/sessions', { exam_id, client_info }),
  session: (id: string) => api.get<SessionOut>(`/sessions/${id}`),
  mine: () => api.get<SessionBrief[]>('/sessions/mine'),
  systemCheck: (id: string, body: Record<string, unknown>) => api.post<SessionOut>(`/sessions/${id}/system-check`, body),
  consent: (id: string, notice_version: string, scopes: string[]) => api.post<SessionOut>(`/sessions/${id}/consent`, { notice_version, scopes, accepted: true }),
  identity: (id: string, body: Record<string, unknown>) => api.post<IdentityResult>(`/sessions/${id}/identity`, body),
  /** Эталонное фото для локальной сверки (ТЗ §12): только своей сессии, сервер пишет доступ в аудит. */
  identityReference: (id: string) => api.get<Blob>(`/sessions/${id}/identity/reference`),
  start: (id: string) => api.post<SessionOut>(`/sessions/${id}/start`),
  saveAnswers: (id: string, answers: { question_id: string; answer: Record<string, unknown> | null; idempotency_key: string; client_timestamp: string }[], source: 'online' | 'offline_sync') =>
    api.patch<{ results: AnswerAck[]; server_time: string; deadline_at: string | null; status: string }>(`/sessions/${id}/answers`, { answers, source }),
  heartbeat: (id: string, seq: number, sensor_status?: SensorStatus | null, last_event_seq?: number) =>
    api.post<{ server_time: string; acked_event_seq: number; status: string; deadline_at: string | null; remaining_seconds: number | null }>(`/sessions/${id}/heartbeat`, { seq, sensor_status, last_event_seq, client_time: new Date().toISOString() }, { retryOn401: true }),
  submit: (id: string) => api.post<SessionOut>(`/sessions/${id}/submit`, { confirm: true }),
  sync: (id: string) => api.get<{ status: string; server_time: string; deadline_at: string | null; remaining_seconds: number | null; acked_event_seq: number; answers: AnswerState[] }>(`/sessions/${id}/sync`),
  results: (id: string) => api.get<ResultsOut>(`/sessions/${id}/results`),
  events: (id: string, events: unknown[]) => api.post<{ accepted: number; duplicates: number; rejected: unknown[]; acked_event_seq: number; server_time: string }>(`/sessions/${id}/events`, { events, client_time: new Date().toISOString() }),
  presign: (body: Record<string, unknown>) => api.post<{ media_id: string; upload_mode: 'presigned' | 'backend_stream'; upload: { url: string | null; method: string; headers: Record<string, string> }; stream_upload_path: string }>('/media/presign', body),
  complete: (mediaId: string, body: Record<string, unknown>) => api.post(`/media/${mediaId}/complete`, body),
  streamUpload: (path: string, blob: Blob, filename: string, clientEventIds?: string[]) => {
    const fd = new FormData();
    fd.append('file', blob, filename);
    // по этим id сервер связывает клип с инцидентом — так же, как при presigned-загрузке
    if (clientEventIds?.length) fd.append('client_event_ids', clientEventIds.join(','));
    return api.post(path, fd);
  },
  messages: (id: string) => api.get<{ id: string; kind: string; text: string; created_at: string; read_at: string | null }[]>(`/proctor/sessions/${id}/messages`),
  readMessage: (id: string, messageId: string) => api.post(`/proctor/sessions/${id}/messages/${messageId}/read`),
  incidents: (id: string) => api.get<{ id: string; incident_type: string; severity: string; status: string; started_at: string; summary: string | null }[]>(`/sessions/${id}/incidents`),
  appeals: () => api.get<{ items: Appeal[]; total: number }>('/appeals'),
  createAppeal: (body: { session_id: string; incident_id?: string | null; reason: string }) => api.post<Appeal>('/appeals', body),
  consentNotice: () => api.get<{ version: string; text: Record<string, string> }>('/admin/consent-notice').catch(() => null),
};

export interface Appeal { id: string; session_id: string; incident_id: string | null; reason: string; status: string; decision_comment: string | null; decided_at: string | null; created_at: string }
