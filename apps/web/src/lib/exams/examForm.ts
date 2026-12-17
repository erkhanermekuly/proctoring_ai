/**
 * Exam editor model: `datetime-local` values in the user's time zone ↔ ISO UTC in the API.
 * Errors block saving; warnings (duration longer than the window, too few questions for the
 * random selection, no questions) only block publication, which the server re-checks.
 */
import type { ExamProctoringRules, ResultsVisibility } from "../types";
import type { ExamPayload, Problem, StaffExam } from "../types/exams";
import { isoToLocalInput, localInputToIso, minutesBetween } from "./datetime";
import { normalizeRules, rulesFromExam } from "./proctoringRules";

export interface SelectedQuestion {
  id: string;
  prompt: string;
  question_type: string;
  points: number;
}

export interface ExamFormState {
  title: string;
  description: string;
  startsAt: string;
  endsAt: string;
  duration: string;
  maxAttempts: string;
  randomizeQuestions: boolean;
  randomizeOptions: boolean;
  questionsPerAttempt: string;
  consentVersion: string;
  requiresCamera: boolean;
  requiresMicrophone: boolean;
  requiresScreenShare: boolean;
  requiresIdentityCheck: boolean;
  allowedMaterials: string;
  resultsVisibility: ResultsVisibility;
  policyId: string;
  /** The exam's own proctoring rules (a full copy once anything is changed); null — the policy applies. */
  proctoring: ExamProctoringRules | null;
  /** Exam by subject (question bank): its questions follow the bank; "" — questions picked by hand. */
  bankId: string;
  questions: SelectedQuestion[];
}

/** Questions per student offered for an exam by subject. */
export const SUBJECT_ATTEMPT_PRESETS = [20, 30] as const;

function localAt(base: Date, dayOffset: number, hours: number): string {
  const date = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hours, 0, 0);
  return isoToLocalInput(date.toISOString());
}

/** New exam: tomorrow 09:00–12:00 local time, 60 minutes, one attempt. */
export function emptyExamForm(now: Date = new Date()): ExamFormState {
  return {
    title: "",
    description: "",
    startsAt: localAt(now, 1, 9),
    endsAt: localAt(now, 1, 12),
    duration: "60",
    maxAttempts: "1",
    randomizeQuestions: false,
    randomizeOptions: false,
    questionsPerAttempt: "",
    consentVersion: "1.0",
    requiresCamera: true,
    requiresMicrophone: true,
    requiresScreenShare: false,
    requiresIdentityCheck: true,
    allowedMaterials: "",
    resultsVisibility: "AFTER_GRADING",
    policyId: "",
    proctoring: null,
    bankId: "",
    questions: [],
  };
}

export function examFormFromExam(exam: StaffExam): ExamFormState {
  return {
    title: exam.title,
    description: exam.description ?? "",
    startsAt: isoToLocalInput(exam.starts_at),
    endsAt: isoToLocalInput(exam.ends_at),
    duration: String(exam.duration_minutes),
    maxAttempts: String(exam.max_attempts),
    randomizeQuestions: Boolean(exam.randomize_questions),
    randomizeOptions: Boolean(exam.randomize_options),
    questionsPerAttempt: exam.questions_per_attempt ? String(exam.questions_per_attempt) : "",
    consentVersion: exam.consent_version,
    requiresCamera: exam.requires_camera,
    requiresMicrophone: exam.requires_microphone,
    requiresScreenShare: exam.requires_screen_share,
    requiresIdentityCheck: exam.requires_identity_check,
    allowedMaterials: exam.allowed_materials ?? "",
    resultsVisibility: (exam.results_visibility as ResultsVisibility | undefined) ?? "AFTER_GRADING",
    policyId: exam.policy_id ?? "",
    proctoring: rulesFromExam(exam.proctoring),
    bankId: exam.question_bank_id ?? "",
    questions: exam.questions.map((question) => ({
      id: question.id,
      prompt: question.prompt,
      question_type: String(question.question_type),
      points: question.points,
    })),
  };
}

function integer(text: string): number {
  const trimmed = text.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

export interface FormCheck {
  errors: Problem[];
  warnings: Problem[];
}

export function examFormProblems(form: ExamFormState): FormCheck {
  const errors: Problem[] = [];
  const warnings: Problem[] = [];
  if (form.title.trim().length < 2) errors.push({ field: "title", code: "TITLE_REQUIRED" });
  const starts = localInputToIso(form.startsAt);
  const ends = localInputToIso(form.endsAt);
  if (!starts) errors.push({ field: "starts_at", code: "START_INVALID" });
  if (!ends) errors.push({ field: "ends_at", code: "END_INVALID" });
  const duration = integer(form.duration);
  if (!(duration >= 1 && duration <= 1440)) errors.push({ field: "duration_minutes", code: "DURATION_INVALID" });
  const attempts = integer(form.maxAttempts);
  if (!(attempts >= 1 && attempts <= 100)) errors.push({ field: "max_attempts", code: "ATTEMPTS_INVALID" });
  const perAttempt = form.questionsPerAttempt.trim() ? integer(form.questionsPerAttempt) : null;
  if (perAttempt !== null && !(perAttempt >= 1 && perAttempt <= 1000)) {
    errors.push({ field: "questions_per_attempt", code: "QUESTIONS_PER_ATTEMPT_INVALID" });
  }
  if (!form.consentVersion.trim()) errors.push({ field: "consent_version", code: "CONSENT_VERSION_REQUIRED" });
  if (starts && ends) {
    const windowMinutes = minutesBetween(starts, ends);
    if (windowMinutes <= 0) errors.push({ field: "ends_at", code: "EXAM_WINDOW_INVALID" });
    else if (duration > windowMinutes) {
      warnings.push({ field: "duration_minutes", code: "EXAM_DURATION_EXCEEDS_WINDOW", window_minutes: Math.floor(windowMinutes) });
    }
  }
  // Exam by subject: the questions come from the bank, the server checks their number on publish.
  if (!form.bankId && !form.questions.length) warnings.push({ field: "question_ids", code: "EXAM_NO_QUESTIONS" });
  if (!form.bankId && perAttempt !== null && perAttempt > form.questions.length && form.questions.length > 0) {
    warnings.push({ field: "questions_per_attempt", code: "QUESTIONS_PER_ATTEMPT_TOO_LARGE", question_count: form.questions.length });
  }
  return { errors, warnings };
}

/** Payload for POST /exams and PATCH /exams/{id}; call only when there are no errors. */
export function examFormToPayload(form: ExamFormState): ExamPayload {
  const perAttempt = form.questionsPerAttempt.trim() ? integer(form.questionsPerAttempt) : null;
  return {
    title: form.title.trim(),
    description: form.description.trim() || null,
    starts_at: localInputToIso(form.startsAt) ?? "",
    ends_at: localInputToIso(form.endsAt) ?? "",
    duration_minutes: integer(form.duration),
    max_attempts: integer(form.maxAttempts),
    randomize_questions: form.randomizeQuestions,
    randomize_options: form.randomizeOptions,
    ...(form.bankId ? {} : { question_ids: form.questions.map((question) => question.id) }),
    question_bank_id: form.bankId || null,
    consent_version: form.consentVersion.trim(),
    requires_camera: form.requiresCamera,
    requires_microphone: form.requiresMicrophone,
    requires_screen_share: form.requiresScreenShare,
    requires_identity_check: form.requiresIdentityCheck,
    allowed_materials: form.allowedMaterials.trim() || null,
    results_visibility: form.resultsVisibility,
    policy_id: form.policyId || null,
    proctoring: form.proctoring ? normalizeRules(form.proctoring) : null,
    questions_per_attempt: perAttempt,
  };
}
