/**
 * Authoring, assignments, grading, results and statistics (F2a). Shapes follow
 * apps/api/app/schemas_exams.py and docs/api/contracts.md «Авторинг, проверка, результаты».
 */
import type { AnswerOption, Exam, ExamProctoringRules, QuestionType, ResultsVisibility } from "../types";

export interface QuestionBank {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  created_by?: string | null;
  question_count?: number | null;
}

export interface AttachmentInfo {
  id: string;
  filename: string;
  media_type: string;
  size_bytes: number;
  sha256?: string | null;
  /** Short-lived `/api/v1/media/<token>` link for previews. */
  url?: string | null;
  expires_at?: string | null;
}

/** A question as its author (or an oversight role) sees it: with the stored correct answer. */
export interface AuthoringQuestion {
  id: string;
  bank_id: string;
  question_type: QuestionType;
  prompt: string;
  content_json: Record<string, unknown> | null;
  points: number;
  difficulty: string | null;
  tags_json: string[] | null;
  options: AnswerOption[];
  correct_answer_json: unknown;
  is_active: boolean;
  created_by: string;
  created_at: string;
  updated_at: string | null;
  /** Used by a published/archived exam: the content can no longer be changed (duplicate it). */
  in_use: boolean;
  exam_count: number;
  attachments: AttachmentInfo[];
}

/** Body of POST /questions and PUT /questions/{id} (canonical formats). */
export interface QuestionPayload {
  bank_id?: string;
  question_type: QuestionType;
  prompt: string;
  content: Record<string, unknown> | null;
  correct_answer: unknown;
  options: { text: string }[];
  points: number;
  difficulty: string | null;
  tags: string[];
}

/** One validation problem (`QUESTION_INVALID`, `EXAM_NOT_READY`, `EXAM_INVALID`). */
export interface Problem {
  field?: string;
  code: string;
  message?: string;
  question_id?: string;
  errors?: Problem[];
  [key: string]: unknown;
}

export interface ImportError {
  index: number;
  code: string;
  message: string;
  problems: Problem[];
}

export interface ImportResult {
  created: number;
  errors: ImportError[];
  dry_run: boolean;
  question_ids: string[];
}

export const EXPORT_FORMAT = "proctoring-questions/v1";

/** Exam as returned to staff (GET/POST/PATCH /exams/{id}). */
export type StaffExam = Exam & {
  question_count?: number | null;
  can_manage?: boolean | null;
};

export interface ExamPayload {
  title: string;
  description: string | null;
  starts_at: string;
  ends_at: string;
  duration_minutes: number;
  max_attempts: number;
  randomize_questions: boolean;
  randomize_options: boolean;
  /** Omitted for an exam by subject: its questions follow the bank. */
  question_ids?: string[];
  question_bank_id: string | null;
  consent_version: string;
  requires_camera: boolean;
  requires_microphone: boolean;
  requires_screen_share: boolean;
  requires_identity_check: boolean;
  allowed_materials: string | null;
  results_visibility: ResultsVisibility;
  policy_id: string | null;
  /** The exam's own proctoring rules; null — follow the policy. */
  proctoring: ExamProctoringRules | null;
  questions_per_attempt: number | null;
}

export type DetectorName = "face" | "objects" | "audio" | "head_pose";
export const DETECTOR_NAMES: DetectorName[] = ["face", "objects", "audio", "head_pose"];

export interface Accommodations {
  disabled_detectors: DetectorName[];
  note: string | null;
}

export interface GroupRef {
  id: string;
  name: string;
}

export interface GroupSummary extends GroupRef {
  code?: string | null;
  member_count?: number;
}

/** A group the exam is assigned to (permanent link): new members get the exam automatically. */
export interface ExamGroupAssignmentRow extends GroupRef {
  group_id: string;
  code: string | null;
  member_count: number;
  assigned_count: number;
  extra_time_minutes: number;
  accommodations: Record<string, unknown> | null;
  assigned_at: string;
}

export interface AssignmentSessionRef {
  id: string;
  attempt_number: number;
  status: string;
  grading_status: string | null;
  submitted_at: string | null;
}

export interface AssignmentRow {
  id: string;
  exam_id: string;
  student_id: string;
  student_name: string;
  student_email: string;
  groups: GroupRef[];
  attempts_used: number;
  last_session: AssignmentSessionRef | null;
  extra_time_minutes: number;
  accommodations: Accommodations | null;
  assigned_at: string;
  assigned_by: string;
  /** Повторный доступ: попытки сверх лимита экзамена, итоговый лимит, личный срок. */
  extra_attempts: number;
  attempts_allowed: number;
  access_until: string | null;
}

export interface RetakeResult {
  granted: AssignmentRow[];
  skipped: { assignment_id: string; reason: "NOT_FOUND" | "SESSION_OPEN" | "NOT_ATTEMPTED" | string }[];
}

export interface Page<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface StaffMember {
  exam_id: string;
  user_id: string;
  role: "TEACHER" | "PROCTOR" | string;
  assigned_at: string;
  full_name?: string | null;
  email?: string | null;
}

export interface GradingQueueItem {
  session_id: string;
  exam_id: string;
  exam_title: string;
  student_id: string;
  student_name: string;
  attempt_number: number;
  status: string;
  submitted_at: string | null;
  grading_status: string | null;
  pending_count: number;
  score_earned: number | null;
  score_possible: number | null;
}

export interface AnswerFileInfo {
  id: string;
  filename: string;
  media_type: string;
  size_bytes: number;
  sha256: string;
  url: string | null;
  expires_at: string | null;
}

export interface GradingItem {
  question_id: string;
  number: number;
  question_type: QuestionType;
  prompt: string;
  content_json: Record<string, unknown> | null;
  options: AnswerOption[];
  correct_answer: unknown;
  max_points: number;
  manual: boolean;
  answered: boolean;
  value: unknown;
  version: number | null;
  answered_at: string | null;
  is_correct: boolean | null;
  awarded_points: number | null;
  requires_manual_grading: boolean;
  graded_at: string | null;
  graded_by: string | null;
  grader_comment: string | null;
  overridden: boolean;
  file: AnswerFileInfo | null;
  attachments: AttachmentInfo[];
}

export interface GradingSessionInfo {
  id: string;
  exam_id: string;
  exam_title: string;
  student_id: string;
  student_name: string;
  student_email: string;
  attempt_number: number;
  status: string;
  started_at: string | null;
  submitted_at: string | null;
  grading_status: string | null;
  score_earned: number | null;
  score_possible: number | null;
}

export interface SessionGrading {
  session: GradingSessionInfo;
  items: GradingItem[];
}

export interface ManualGradeResult {
  session_id: string;
  question_id: string;
  awarded_points: number;
  grading_status: string;
  comment: string | null;
  is_correct: boolean | null;
  score_earned: number | null;
  score_possible: number | null;
}

export type VisibilityState = "NOT_FINISHED" | "HIDDEN" | "AWAITING_GRADING" | "PRELIMINARY" | "FINAL";

export interface MyResult {
  session_id: string;
  exam_id: string;
  exam_title: string;
  attempt_number: number;
  status: string;
  started_at: string | null;
  submitted_at: string | null;
  grading_status: string | null;
  results_visibility: ResultsVisibility | string;
  score_visible: boolean;
  visibility_state: VisibilityState;
  score_earned: number | null;
  score_possible: number | null;
  /** Эпизоды попытки ещё проверяет проктор; балл это не задерживает. */
  awaiting_proctor_review?: boolean;
}

export interface QuestionStat {
  question_id: string;
  number: number;
  question_type: QuestionType;
  prompt: string;
  max_points: number;
  presented: number;
  answered: number;
  graded: number;
  correct: number;
  correct_rate: number | null;
  average_points_fraction: number | null;
  pending_manual: number;
}

export interface ExamStatsTotals {
  assigned: number;
  sessions: number;
  finished: number;
  in_progress: number;
  graded: number;
  pending_manual: number;
  average_score_fraction: number | null;
  min_score_fraction: number | null;
  max_score_fraction: number | null;
}

export interface ExamStats {
  exam_id: string;
  exam_title: string;
  generated_at: string;
  totals: ExamStatsTotals;
  questions: QuestionStat[];
}
