/**
 * API преподавателя (ТЗ §8): курсы, банки вопросов, экзамены, назначения, сессии, инциденты, risk, отчёты.
 * Поля — по схемам apps/api/app/schemas/{courses,questions,exams,sessions,incidents,risk,media,reports}.py.
 */
import { api, ApiError } from '@/shared/api/client';
import type { RiskExplanationData } from '@/shared/ui/RiskExplanation';
import type { TimelineItem } from '@/shared/ui/SessionTimeline';

export interface Page<T> { items: T[]; total: number; page: number; page_size: number }

// ----------------------------------------------------------------------------- courses
export interface Course { id: string; organization_id: string; department_id: string | null; code: string; title: string; description: string | null; owner_id: string; external_id: string | null; is_archived: boolean; created_at: string; updated_at: string }
export interface CourseInput { code?: string; title?: string; description?: string | null; department_id?: string | null; external_id?: string | null; is_archived?: boolean }

// ----------------------------------------------------------------------------- questions
export const QUESTION_TYPES = ['single_choice', 'multiple_choice', 'true_false', 'short_text', 'essay', 'numeric', 'matching', 'ordering', 'fill_in_the_blank', 'file_upload'] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

export interface Bank { id: string; organization_id: string; course_id: string | null; owner_id: string; title: string; description: string | null; categories: string[] | null; is_archived: boolean; exam_id?: string | null; question_count: number; created_at: string; updated_at: string }
export interface BankInput { title?: string; description?: string | null; course_id?: string | null; categories?: string[] | null; is_archived?: boolean }
export interface OptionIn { id?: string | null; text: string; is_correct: boolean; match_key?: string | null; payload?: Record<string, unknown> | null }
export interface OptionOut { id: string; text: string; is_correct: boolean; order_index: number; match_key: string | null; payload: Record<string, unknown> | null }
export interface Question {
  id: string; bank_id: string; question_type: QuestionType; text: string; explanation: string | null; category: string | null; tags: string[] | null; difficulty: number; default_points: number;
  config: Record<string, unknown> | null; media_file_id: string | null; media_url: string | null; version: number; is_active: boolean; created_by: string | null; stats: Record<string, unknown> | null; options: OptionOut[]; created_at: string; updated_at: string;
}
export interface QuestionInput { question_type?: QuestionType; text: string; explanation: string | null; category: string | null; tags: string[]; difficulty: number; default_points: number; config: Record<string, unknown>; media_url: string | null; options: OptionIn[]; is_active?: boolean }
export interface QuestionStats { question_id: string; attempts: number; correct: number; mean_score_ratio: number | null; p_value: number | null; discrimination: number | null }
export interface QuestionImportResult { created: number; skipped: number; errors: Record<string, unknown>[] }

// ----------------------------------------------------------------------------- exams
export type ProctoringMode = 'MANUAL' | 'HYBRID' | 'FULL_AI' | 'RECORDED_REVIEW';
export const PROCTORING_MODES: ProctoringMode[] = ['MANUAL', 'HYBRID', 'FULL_AI', 'RECORDED_REVIEW'];
export const RESULTS_VISIBILITY = ['immediately', 'after_review', 'after_window', 'hidden'] as const;
export const OFFLINE_POLICIES = ['continue', 'pause', 'terminate'] as const;
/** Детекторы policy (services/policies.py::DETECTORS). */
export const DETECTORS = ['face_presence', 'multiple_faces', 'identity_drift', 'head_pose', 'gaze_proxy', 'phone_object', 'voice_activity', 'multiple_speakers', 'scene_quality', 'browser_guard', 'sensor_guard'] as const;

export interface SectionQuestion { id: string; question_id: string; order_index: number; points: number | null; question_type: string; text: string; difficulty: number; category: string | null; default_points?: number | null }
export interface Section { id: string; exam_id: string; title: string; order_index: number; bank_id: string | null; random_count: number | null; shuffle_questions: boolean | null; points_override: number | null; questions: SectionQuestion[] }
export interface SectionInput { title?: string; bank_id?: string | null; random_count?: number | null; shuffle_questions?: boolean | null; points_override?: number | null; questions?: { question_id: string; points?: number | null }[]; order_index?: number }

export interface Exam {
  id: string; organization_id: string; course_id: string | null; owner_id: string; title: string; description: string | null; instructions: string | null; rules_text: string | null; status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  window_start: string | null; window_end: string | null; duration_minutes: number; max_attempts: number; shuffle_questions: boolean; shuffle_options: boolean; pass_score_percent: number | null;
  proctoring_mode: ProctoringMode; policy_id: string | null; ai_profile_id: string | null; detectors: Record<string, boolean> | null; allowed_materials: string[] | null; allowed_urls: string[] | null;
  results_visibility: string; appeals_enabled: boolean; appeal_window_hours: number; offline_policy: string; offline_grace_seconds: number;
  require_identity: boolean; require_screen_share: boolean; require_fullscreen: boolean; require_camera: boolean; require_mic: boolean; block_copy_paste: boolean; lockdown_level: string; external_id: string | null;
  version: number; published_at: string | null; created_at: string; updated_at: string; sections: Section[]; question_count: number; max_score: number;
}
export type ExamInput = Partial<Omit<Exam, 'id' | 'organization_id' | 'owner_id' | 'status' | 'version' | 'published_at' | 'created_at' | 'updated_at' | 'sections' | 'question_count' | 'max_score'>>;

export interface Assignment { id: string; exam_id: string; user_id: string | null; group_id: string | null; assigned_by: string | null; window_start: string | null; window_end: string | null; max_attempts: number | null; extra_time_minutes: number; accommodations: Record<string, unknown> | null; proctor_ids: string[] | null; is_active: boolean; created_at: string }
export interface AssignmentInput { user_ids: string[]; group_ids: string[]; window_start?: string | null; window_end?: string | null; max_attempts?: number | null; extra_time_minutes: number; accommodations?: Record<string, unknown> | null; proctor_ids?: string[] | null }

/** AI-вердикт OpenProctorAI и решение человека (ADR-022) — только в представлении для сотрудников. */
export interface VerdictFields {
  verdict: 'passed' | 'failed' | 'suspicious' | 'warning' | 'violation' | null;
  verdict_override: 'passed' | 'annulled' | null;
  override_reason: string | null;
  override_at: string | null;
  ai_summary: { total_violations?: number; total_severity?: number; effective_severity?: number; violation_types?: string[]; type_counts?: Record<string, number>; score_percent?: number; pass_mark?: number; analysis_version?: string; computed_at?: string } | null;
  annulled?: boolean;
}
export interface SessionBrief extends Partial<VerdictFields> { id: string; exam_id: string; user_id: string; attempt_no: number; status: string; proctoring_mode: string; identity_status: string; started_at: string | null; deadline_at: string | null; completed_at: string | null; score: number | null; max_score: number | null; grading_status: string; risk_score: number; risk_level: string; created_at: string }
export interface ExamStats { exam_id: string; assigned: number; sessions_total: number; completed: number; in_progress: number; terminated: number; mean_score: number | null; median_score: number | null; max_score: number | null; pass_rate: number | null; score_distribution: { bucket: string; count: number }[]; risk_distribution: Record<string, number>; incidents_by_type: Record<string, number>; questions: { question_id: string; text: string; attempts: number; mean_ratio: number | null }[] }
export interface ResultRow extends Partial<VerdictFields> { session_id: string; user_id: string; full_name: string; student_id: string | null; attempt_no: number; status: string; score: number | null; max_score: number | null; percent: number | null; passed: boolean | null; grading_status: string; risk_score: number; risk_level: string; confirmed_incidents: number; started_at: string | null; completed_at: string | null; results_released_at: string | null }
export interface GradingItem { session_id: string; user_id: string; full_name: string; question_id: string; question_type: string; question_text: string; answer: Record<string, unknown> | null; max_points: number; manual_score: number | null; grader_comment: string | null; grading_status: string }

// ----------------------------------------------------------------------------- sessions / risk / incidents
export interface OptionPublic { id: string; text: string; match_key: string | null; payload: Record<string, unknown> | null }
export interface SessionQuestion { question_id: string; position: number; section_id: string; question_type: string; text: string; points: number; media_url: string | null; options: OptionPublic[]; config: Record<string, unknown> }
export interface AnswerState { question_id: string; answer: Record<string, unknown> | null; version: number; updated_at: string; is_final: boolean }
export interface SessionDetail extends Partial<VerdictFields> {
  id: string; exam_id: string; exam_title: string; user_id: string; attempt_no: number; status: string; proctoring_mode: string; identity_status: string; started_at: string | null; deadline_at: string | null; submitted_at: string | null; completed_at: string | null; terminated_at: string | null; termination_reason: string | null;
  consent_accepted_at: string | null; consent_version: string | null; system_check: Record<string, unknown> | null; sensor_status: Record<string, unknown> | null; reconnect_count: number; offline_seconds_total: number; policy_version: string | null; ai_profile_version: string | null;
  grading_status: string; score: number | null; max_score: number | null; requirements: { model_versions?: Record<string, string>; risk_profile?: Record<string, unknown>; detectors?: Record<string, boolean> } & Record<string, unknown>; questions: SessionQuestion[]; answers: AnswerState[]; extra_time_minutes: number; duration_minutes: number;
}
export interface RiskTimelinePoint { at: string; score: number; raw_score: number; level: string; technical_score: number; top_factors: unknown[] | null }
export interface RiskTimeline { session_id: string; profile_version: string | null; rule_version: string | null; points: RiskTimelinePoint[] }
export interface TimelineOut { session_id: string; items: TimelineItem[]; server_time: string }

export interface Incident {
  id: string; session_id: string; exam_id: string; incident_type: string; family: string | null; status: string; severity: string; base_severity: string | null; is_technical: boolean; escalated: boolean; started_at: string; ended_at: string | null; summary: string | null;
  factors: Record<string, unknown> | null; risk_contribution: number; max_confidence: number | null; mean_quality: number | null; source: string; escalated_to: string | null; escalated_at: string | null; last_decision: string | null; last_reviewed_at: string | null; evidence_expected: boolean; created_at: string;
}
export interface IncidentReview { id: string; reviewer_id: string; reviewer_role: string | null; decision: string; previous_status: string; new_status: string; comment: string | null; severity_override: string | null; created_at: string }
export interface MediaBrief { id: string; media_kind: string; status: string; started_at: string | null; ended_at: string | null; trigger_at: string | null; duration_ms: number | null; size_bytes: number | null; content_type: string | null; codec: string | null; sha256_verified: boolean; uploaded_at: string | null }
export interface EventOut { id: string; event_type: string; source: string; detector: string | null; started_at: string; ended_at: string | null; confidence: number; quality_score: number; severity: string; is_technical: boolean; model_version: string | null; payload: Record<string, unknown> | null }
export interface IncidentDetail extends Incident { events: EventOut[]; reviews: IncidentReview[]; media: MediaBrief[]; student: Record<string, unknown> | null; session_status: string | null }
export type ReviewDecision = 'CONFIRMED' | 'REJECTED' | 'INCONCLUSIVE';
export interface DownloadOut { media_id: string; url: string; expires_in: number; mode: string; content_type: string | null; sha256: string | null }

// ----------------------------------------------------------------------------- reference lists (могут отсутствовать — 404)
export interface Policy { id: string; name: string; version: string; mode: string; is_default: boolean; is_active: boolean; is_template?: boolean }
export interface AIProfile { id: string; name: string; kind: string; version: string; rule_version: string | null; is_default: boolean; is_active: boolean }
export interface UserBrief { id: string; full_name: string; email: string; student_id: string | null; roles?: string[] }
export interface Group { id: string; name: string; code: string; member_count: number }

// ----------------------------------------------------------------------------- reports (пишется параллельно; 404/501 обрабатываются мягко)
export interface ExamReport { report_type: string; generated_at: string | null; exam: Record<string, unknown>; participants: Record<string, unknown>; scores: Record<string, unknown>; incidents: Record<string, unknown>; risk_distribution: Record<string, number>; sessions: Record<string, unknown>[]; questions: Record<string, unknown>[] }
export interface ExportOut { media_id?: string; url: string; filename?: string; content_type?: string }

/** 404/501/405 — функция ещё не реализована или недоступна: показываем нейтральное сообщение, не ошибку. */
export function isUnavailable(e: unknown): boolean {
  return e instanceof ApiError && [404, 405, 501].includes(e.status);
}

async function optional<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof ApiError && [403, 404, 405, 501].includes(e.status)) return null;
    throw e;
  }
}
function unwrap<T>(v: T[] | Page<T> | null): T[] | null {
  if (v === null) return null;
  return Array.isArray(v) ? v : v.items;
}

/** Скачивание Blob через временную ссылку. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** Результат экспорта: Blob (csv/xlsx), JSON-объект (json) либо {url} (presigned-ссылка). */
export function downloadResult(res: unknown, filename: string): void {
  if (res instanceof Blob) return saveBlob(res, filename);
  if (res && typeof res === 'object' && typeof (res as ExportOut).url === 'string') {
    window.open((res as ExportOut).url, '_blank', 'noopener');
    return;
  }
  saveBlob(new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' }), filename.endsWith('.json') ? filename : `${filename}.json`);
}

export const teacherApi = {
  // courses
  courses: (q: { search?: string; include_archived?: boolean } = {}) => api.get<Page<Course>>('/courses', { query: { ...q, page_size: 500 } }),
  createCourse: (body: CourseInput) => api.post<Course>('/courses', body),
  updateCourse: (id: string, body: CourseInput) => api.patch<Course>(`/courses/${id}`, body),
  deleteCourse: (id: string) => api.delete<{ ok: boolean }>(`/courses/${id}`),
  // question banks
  banks: (q: { course_id?: string; include_archived?: boolean } = {}) => api.get<Bank[]>('/questions/banks', { query: q }),
  createBank: (body: BankInput) => api.post<Bank>('/questions/banks', body),
  updateBank: (id: string, body: BankInput) => api.patch<Bank>(`/questions/banks/${id}`, body),
  questions: (bankId: string, q: { question_type?: string; category?: string; tag?: string; difficulty?: number | string; search?: string; include_inactive?: boolean; page?: number; page_size?: number } = {}) =>
    api.get<Page<Question>>(`/questions/banks/${bankId}/questions`, { query: { page_size: 200, ...q } }),
  createQuestion: (bankId: string, body: QuestionInput) => api.post<Question>(`/questions/banks/${bankId}/questions`, body),
  updateQuestion: (id: string, body: Partial<QuestionInput>) => api.patch<Question>(`/questions/${id}`, body),
  question: (id: string) => api.get<Question>(`/questions/${id}`),
  // вопросы прямо в экзамене: банк экзамена и секция «Вопросы» создаются автоматически
  addExamQuestion: (examId: string, body: QuestionInput & { section_id?: string | null }) => api.post<Exam>(`/exams/${examId}/questions`, body),
  removeExamQuestion: (examId: string, sectionId: string, questionId: string) => api.delete<Exam>(`/exams/${examId}/sections/${sectionId}/questions/${questionId}`),
  deleteQuestion: (id: string) => api.delete<{ ok: boolean }>(`/questions/${id}`),
  questionStats: (id: string) => api.get<QuestionStats>(`/questions/${id}/stats`),
  exportBank: (bankId: string, format: 'json' | 'csv') => api.get<unknown>(`/questions/banks/${bankId}/export`, { query: { format } }),
  importBank: (bankId: string, file: File, format?: 'json' | 'csv') => {
    const fd = new FormData();
    fd.append('file', file, file.name);
    return api.post<QuestionImportResult>(`/questions/banks/${bankId}/import`, fd, { query: { format } });
  },
  // exams
  exams: (q: { status?: string; search?: string; course_id?: string } = {}) => api.get<Page<Exam>>('/exams', { query: { mine: true, page_size: 200, ...q } }),
  exam: (id: string) => api.get<Exam>(`/exams/${id}`),
  createExam: (body: ExamInput) => api.post<Exam>('/exams', body),
  updateExam: (id: string, body: ExamInput) => api.patch<Exam>(`/exams/${id}`, body),
  publish: (id: string) => api.post<Exam>(`/exams/${id}/publish`),
  unpublish: (id: string) => api.post<Exam>(`/exams/${id}/unpublish`),
  archive: (id: string) => api.post<Exam>(`/exams/${id}/archive`),
  // полное удаление: доступно, пока по экзамену нет сессий (иначе только архив)
  deleteExam: (id: string) => api.delete<{ ok: boolean }>(`/exams/${id}`),
  addSection: (examId: string, body: SectionInput) => api.post<Exam>(`/exams/${examId}/sections`, body),
  updateSection: (examId: string, sectionId: string, body: SectionInput) => api.patch<Exam>(`/exams/${examId}/sections/${sectionId}`, body),
  deleteSection: (examId: string, sectionId: string) => api.delete<Exam>(`/exams/${examId}/sections/${sectionId}`),
  assignments: (examId: string) => api.get<Assignment[]>(`/exams/${examId}/assignments`),
  createAssignments: (examId: string, body: AssignmentInput) => api.post<Assignment[]>(`/exams/${examId}/assignments`, body),
  deleteAssignment: (examId: string, id: string) => api.delete<{ ok: boolean }>(`/exams/${examId}/assignments/${id}`),
  examSessions: (examId: string, status?: string) => api.get<SessionBrief[]>(`/exams/${examId}/sessions`, { query: { status } }),
  examStats: (examId: string) => api.get<ExamStats>(`/exams/${examId}/stats`),
  examResults: (examId: string) => api.get<ResultRow[]>(`/exams/${examId}/results`),
  releaseResults: (examId: string, session_ids?: string[]) => api.post<{ ok: boolean; message?: string | null }>(`/exams/${examId}/results/release`, { session_ids: session_ids ?? null }),
  gradingQueue: (examId: string) => api.get<GradingItem[]>(`/exams/${examId}/grading`),
  grade: (sessionId: string, questionId: string, body: { score: number; comment: string | null }) => api.post<AnswerState>(`/sessions/${sessionId}/answers/${questionId}/grade`, body),
  // session review
  session: (id: string) => api.get<SessionDetail>(`/sessions/${id}`),
  sessionRisk: (id: string) => api.get<RiskExplanationData>(`/sessions/${id}/risk`),
  sessionRiskTimeline: (id: string) => api.get<RiskTimeline>(`/sessions/${id}/risk/timeline`),
  sessionTimeline: (id: string) => api.get<TimelineOut>(`/sessions/${id}/timeline`),
  sessionIncidents: (id: string) => api.get<Incident[]>(`/sessions/${id}/incidents`),
  incident: (id: string) => api.get<IncidentDetail>(`/incidents/${id}`),
  review: (id: string, body: { decision: ReviewDecision; comment: string | null }) => api.patch<Incident>(`/incidents/${id}/review`, body),
  overrideVerdict: (sessionId: string, body: { action: 'passed' | 'annulled'; reason: string }) => api.patch<VerdictFields & { session_id: string }>(`/sessions/${sessionId}/verdict-override`, body),
  escalate: (id: string, body: { to: 'teacher' | 'committee'; comment: string | null }) => api.post<Incident>(`/incidents/${id}/escalate`, body),
  mediaDownload: (mediaId: string, mode: 'view' | 'download' = 'view') => api.get<DownloadOut>(`/media/${mediaId}/download`, { query: { mode } }),
  // reference lists — при отсутствии эндпоинта возвращают null
  policies: () => optional(api.get<Policy[] | Page<Policy>>('/policies')).then(unwrap),
  aiProfiles: () => optional(api.get<AIProfile[] | Page<AIProfile>>('/ai/profiles')).then(unwrap),
  users: (role: string, search?: string) => optional(api.get<Page<UserBrief>>('/users', { query: { role, search, page_size: 500 } })).then(unwrap),
  user: (id: string) => optional(api.get<UserBrief>(`/users/${id}`)),
  groups: () => optional(api.get<Page<Group>>('/organizations/groups', { query: { page_size: 500 } })).then(unwrap),
  // reports
  examReport: (examId: string) => api.get<ExamReport>(`/reports/exams/${examId}`),
  researchReport: (examId: string) => api.get<Record<string, unknown>>(`/reports/research/${examId}`),
  exportExamReport: (examId: string, format: 'csv' | 'xlsx' | 'json') => api.get<unknown>(`/reports/exams/${examId}/export`, { query: { format } }),
};

/**
 * Дублирование экзамена: создаёт новый черновик с теми же настройками и секциями (ТЗ §8).
 * Назначения, сессии и результаты не копируются — они принадлежат исходному экзамену.
 */
export async function duplicateExam(source: Exam, title: string): Promise<Exam> {
  const src = source.sections?.length ? source : await teacherApi.exam(source.id);
  const body: ExamInput = {
    title,
    description: src.description,
    instructions: src.instructions,
    rules_text: src.rules_text,
    course_id: src.course_id,
    window_start: src.window_start,
    window_end: src.window_end,
    duration_minutes: src.duration_minutes,
    max_attempts: src.max_attempts,
    shuffle_questions: src.shuffle_questions,
    shuffle_options: src.shuffle_options,
    pass_score_percent: src.pass_score_percent,
    proctoring_mode: src.proctoring_mode,
    policy_id: src.policy_id,
    ai_profile_id: src.ai_profile_id,
    detectors: src.detectors,
    allowed_materials: src.allowed_materials ?? [],
    allowed_urls: src.allowed_urls ?? [],
    results_visibility: src.results_visibility,
    appeals_enabled: src.appeals_enabled,
    appeal_window_hours: src.appeal_window_hours,
    offline_policy: src.offline_policy,
    offline_grace_seconds: src.offline_grace_seconds,
    require_identity: src.require_identity,
    require_screen_share: src.require_screen_share,
    require_fullscreen: src.require_fullscreen,
    require_camera: src.require_camera,
    require_mic: src.require_mic,
    block_copy_paste: src.block_copy_paste,
    lockdown_level: src.lockdown_level,
    external_id: null,
  };
  let created = await teacherApi.createExam(body);
  for (const s of [...(src.sections ?? [])].sort((a, b) => a.order_index - b.order_index)) {
    created = await teacherApi.addSection(created.id, {
      title: s.title,
      bank_id: s.bank_id,
      random_count: s.random_count,
      shuffle_questions: s.shuffle_questions,
      points_override: s.points_override,
      questions: [...s.questions].sort((a, b) => a.order_index - b.order_index).map((q) => ({ question_id: q.question_id, points: q.points })),
    });
  }
  return created;
}
