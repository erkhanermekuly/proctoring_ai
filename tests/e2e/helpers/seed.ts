import { ApiClient, iso, type Credentials } from "./api";
import { USER_PASSWORD } from "./env";
import { record } from "./findings";
import { loadWorld, updateWorld, type ExamRecord, type QuestionRecord, type UserRecord } from "./state";

/** Logical users of the scenario → role code. */
export const USER_ROLES: Record<string, string> = {
  /** Created in the Users UI with a temporary password (first sign-in changes it in the UI). */
  teacher: "TEACHER",
  /** Created in the Users UI with a temporary password. */
  student: "STUDENT",
  /** Seeded through the API (must_change_password=false). */
  teacher2: "TEACHER",
  proctor: "PROCTOR",
  student2: "STUDENT",
  student3: "STUDENT",
  /** EXAM_COMMITTEE requires MFA: enrolled in the UI by 03-account. */
  committee: "EXAM_COMMITTEE",
  /** Target of the admin's password reset / block / role change in 01. */
  resetme: "STUDENT",
};

/** Users that 01-admin creates through the UI; everyone else is seeded through the API. */
export const UI_CREATED_USERS = ["teacher", "student"];

export function userSpec(key: string, runId = loadWorld().runId) {
  const role = USER_ROLES[key];
  if (!role) throw new Error(`unknown user key ${key}`);
  return {
    key,
    role,
    email: `e2e.${key}.${runId}@example.edu`,
    full_name: `E2E ${key[0].toUpperCase()}${key.slice(1)} ${runId}`,
    password: USER_PASSWORD,
  };
}

/** Temporary password used when the UI creates a user (must be changed at first sign-in). */
export function temporaryPassword(runId = loadWorld().runId): string {
  return `Tmp-${runId}-Kq7!zx`;
}

export async function findUserByEmail(admin: ApiClient, email: string): Promise<any | null> {
  const result = await admin.get<{ items: any[] }>(`/admin/users?q=${encodeURIComponent(email)}&limit=50&offset=0`);
  if (!result.ok) throw new Error(`GET /admin/users → ${result.status} ${result.text}`);
  return result.json.items.find((user) => user.email.toLowerCase() === email.toLowerCase()) ?? null;
}

export function rememberUser(key: string, user: { id: string }, createdVia: UserRecord["createdVia"], extra: Partial<UserRecord> = {}): UserRecord {
  const spec = userSpec(key);
  const record: UserRecord = {
    id: user.id,
    email: spec.email,
    password: spec.password,
    full_name: spec.full_name,
    role: spec.role,
    createdVia,
    ...extra,
  };
  updateWorld((world) => {
    world.users[key] = { ...world.users[key], ...record };
  });
  return record;
}

export function updateUser(key: string, changes: Partial<UserRecord>): UserRecord {
  const world = updateWorld((w) => {
    w.users[key] = { ...w.users[key], ...changes };
  });
  return world.users[key];
}

/** Current credentials of a user of this run (password/TOTP change during the run). */
function credentialsOf(email: string, fallback: UserRecord): Credentials {
  const current = Object.values(loadWorld().users).find((user) => user.email === email) ?? fallback;
  return { email: current.email, password: current.password, totpSecret: current.totpSecret, recoveryCodes: current.recoveryCodes };
}

export function apiAs(user: UserRecord): ApiClient {
  return ApiClient.for(user.email, () => credentialsOf(user.email, user));
}

/** Returns the user of the run, creating it through the API when the UI flow did not. */
export async function ensureUser(key: string): Promise<UserRecord> {
  const world = loadWorld();
  if (world.users[key]) return world.users[key];
  const admin = ApiClient.admin();
  const spec = userSpec(key, world.runId);
  const existing = await findUserByEmail(admin, spec.email);
  if (existing) {
    // Created by an interrupted UI step: the password is unknown → reset it through the API.
    const reset = await admin.must("POST", `/admin/users/${existing.id}/password-reset`);
    return rememberUser(key, existing, "ui", { password: reset.temporary_password, mustChangePassword: true });
  }
  const created = await admin.must("POST", "/admin/users", {
    email: spec.email,
    full_name: spec.full_name,
    password: spec.password,
    role_codes: [spec.role],
    must_change_password: false,
  });
  const recorded = rememberUser(key, created, "api", { mustChangePassword: false });
  if (UI_CREATED_USERS.includes(key)) {
    record("INFO", `FALLBACK-USER-${key.toUpperCase()}`, `${key} seeded through the API (the Users UI step did not create it)`);
  }
  return recorded;
}

/**
 * The user with a completed account setup (password changed, MFA enrolled for committee roles),
 * ready for API calls. Performs the setup through the API only when the UI scenario did not.
 */
export async function ensureReady(key: string): Promise<UserRecord> {
  let user = await ensureUser(key);
  const api = apiAs(user);
  await api.token();
  if (api.setupRequired) {
    const before = api.setupRequired;
    const changes = await api.completeSetup(USER_PASSWORD);
    user = updateUser(key, { ...changes, mustChangePassword: false });
    record("INFO", `FALLBACK-SETUP-${key.toUpperCase()}`, `${key}: account setup (${before}) completed through the API, not in the UI`);
    // New tokens after a password change: make sure the client uses them.
    await api.token();
  }
  return user;
}

// ---------------------------------------------------------------------------------------------
// Content (teacher)
// ---------------------------------------------------------------------------------------------

export interface QuestionDef {
  type: string;
  prompt: string;
  options?: string[];
  content?: Record<string, unknown>;
  correct_answer?: unknown;
  points: number;
}

/**
 * One question of each of the 10 types (ТЗ §11), in the canonical Phase B formats: choice /
 * ordering answers are option *positions*, MATCHING = options are the left items +
 * `content.targets`, correct = target index per left position.
 */
export function questionDefs(runId: string): QuestionDef[] {
  return [
    { type: "SINGLE_CHOICE", prompt: `[${runId}] 2 + 2 = ?`, options: ["3", "4", "5", "22"], correct_answer: 1, points: 1 },
    { type: "MULTIPLE_CHOICE", prompt: `[${runId}] Select the prime numbers`, options: ["2", "3", "4", "9"], correct_answer: [0, 1], points: 1 },
    { type: "TRUE_FALSE", prompt: `[${runId}] The Earth orbits the Sun`, correct_answer: true, points: 1 },
    { type: "SHORT_TEXT", prompt: `[${runId}] Capital of Kazakhstan (one word)`, points: 1 },
    { type: "ESSAY", prompt: `[${runId}] Describe academic integrity`, points: 2 },
    { type: "NUMERIC", prompt: `[${runId}] Pi rounded to two decimals`, content: { tolerance: 0.01 }, correct_answer: 3.14, points: 1 },
    {
      type: "MATCHING",
      prompt: `[${runId}] Match each country with its capital`,
      options: ["Kazakhstan", "France"],
      content: { targets: ["Astana", "Paris"] },
      correct_answer: [0, 1],
      points: 1,
    },
    { type: "ORDERING", prompt: `[${runId}] Order the numbers ascending`, options: ["3", "1", "2"], correct_answer: [1, 2, 0], points: 1 },
    { type: "FILL_IN_THE_BLANK", prompt: `[${runId}] The chemical formula of water is ___`, content: { case_sensitive: false }, correct_answer: "H2O", points: 1 },
    { type: "IMAGE_FILE", prompt: `[${runId}] Upload a photo of your notes`, points: 1 },
  ];
}

export const ALL_TYPES = questionDefs("x").map((def) => def.type);
/** Points of the 10-question exam and of its automatically graded part (7 closed questions). */
export const TOTAL_POINTS = 11;
export const AUTO_POINTS = 7;

export async function ensureQuestions(teacher: ApiClient): Promise<Record<string, QuestionRecord>> {
  let world = loadWorld();
  if (ALL_TYPES.every((type) => world.questions[type])) return world.questions;
  if (!world.bankId) {
    const bank = await teacher.must("POST", "/question-banks", { name: `E2E API bank ${world.runId}`, description: "Created by the Playwright E2E suite" });
    world = updateWorld((w) => {
      w.bankId = bank.id;
    });
  }
  for (const def of questionDefs(world.runId)) {
    if (world.questions[def.type]) continue;
    const created = await teacher.must("POST", "/questions", {
      bank_id: world.bankId,
      question_type: def.type,
      prompt: def.prompt,
      options: (def.options ?? []).map((text) => ({ text })),
      content: def.content,
      correct_answer: def.correct_answer,
      points: def.points,
      tags: ["e2e"],
    });
    world = updateWorld((w) => {
      w.questions[def.type] = { id: created.id, type: def.type, prompt: def.prompt, points: def.points };
    });
  }
  return world.questions;
}

export interface ExamOptions {
  title: string;
  questionTypes: string[];
  requiresCamera: boolean;
  requiresMicrophone: boolean;
  requiresIdentity: boolean;
  requiresScreenShare?: boolean;
  randomizeQuestions?: boolean;
  randomizeOptions?: boolean;
  durationMinutes?: number;
  maxAttempts?: number;
  resultsVisibility?: "HIDDEN" | "AFTER_GRADING" | "IMMEDIATE";
  allowedMaterials?: string;
  policyId?: string | null;
  /** Window: opens `startsInMinutes` from now (negative = already open), closes after `windowHours`. */
  startsInMinutes?: number;
  windowHours?: number;
}

export async function ensureExam(teacher: ApiClient, key: string, options: ExamOptions): Promise<ExamRecord> {
  const world = loadWorld();
  if (world.exams[key]) return world.exams[key];
  const questions = await ensureQuestions(teacher);
  const questionIds = options.questionTypes.map((type) => questions[type].id);
  const now = Date.now();
  const startsAt = now + (options.startsInMinutes ?? -5) * 60_000;
  const exam = await teacher.must("POST", "/exams", {
    title: options.title,
    description: `E2E ${key} exam (${world.runId})`,
    starts_at: iso(new Date(startsAt)),
    ends_at: iso(new Date(startsAt + (options.windowHours ?? 6) * 3600_000)),
    duration_minutes: options.durationMinutes ?? 60,
    max_attempts: options.maxAttempts ?? 1,
    randomize_questions: options.randomizeQuestions ?? false,
    randomize_options: options.randomizeOptions ?? false,
    question_ids: questionIds,
    consent_version: "1.0",
    requires_camera: options.requiresCamera,
    requires_microphone: options.requiresMicrophone,
    requires_screen_share: options.requiresScreenShare ?? false,
    requires_identity_check: options.requiresIdentity,
    results_visibility: options.resultsVisibility ?? "AFTER_GRADING",
    allowed_materials: options.allowedMaterials ?? null,
    policy_id: options.policyId ?? null,
  });
  await teacher.must("POST", `/exams/${exam.id}/publish`);
  const recordValue: ExamRecord = { id: exam.id, title: options.title, questionIds, resultsVisibility: options.resultsVisibility ?? "AFTER_GRADING" };
  updateWorld((w) => {
    w.exams[key] = recordValue;
  });
  return recordValue;
}

export type ExamKey = "idcheck" | "simple" | "a11y" | "live" | "screen" | "deadline" | "hidden" | "aftergrading" | "immediate";

export function examOptions(key: ExamKey, runId = loadWorld().runId): ExamOptions {
  switch (key) {
    case "idcheck":
      return {
        title: `E2E Main exam ${runId}`,
        questionTypes: ALL_TYPES,
        requiresCamera: true,
        requiresMicrophone: true,
        requiresIdentity: true,
        randomizeQuestions: true,
        randomizeOptions: true,
        durationMinutes: 60,
        allowedMaterials: "A calculator is not allowed. Paper for notes is allowed.",
      };
    case "simple":
      return { title: `E2E Phone exam ${runId}`, questionTypes: ["SINGLE_CHOICE", "ESSAY"], requiresCamera: true, requiresMicrophone: true, requiresIdentity: false, durationMinutes: 30 };
    case "live":
      return { title: `E2E Live exam ${runId}`, questionTypes: ["SINGLE_CHOICE", "ESSAY"], requiresCamera: true, requiresMicrophone: true, requiresIdentity: true, durationMinutes: 30 };
    case "a11y":
      return {
        title: `E2E Keyboard exam ${runId}`,
        questionTypes: ["SINGLE_CHOICE", "MULTIPLE_CHOICE", "TRUE_FALSE", "MATCHING", "ORDERING"],
        requiresCamera: false,
        requiresMicrophone: false,
        requiresIdentity: false,
        durationMinutes: 30,
      };
    case "screen":
      return { title: `E2E Screen exam ${runId}`, questionTypes: ["SINGLE_CHOICE", "ESSAY"], requiresCamera: true, requiresMicrophone: true, requiresIdentity: false, requiresScreenShare: true, durationMinutes: 30 };
    case "deadline":
      return { title: `E2E Deadline exam ${runId}`, questionTypes: ["SINGLE_CHOICE", "ESSAY"], requiresCamera: false, requiresMicrophone: false, requiresIdentity: false, durationMinutes: 1 };
    case "hidden":
      return { title: `E2E Hidden-score exam ${runId}`, questionTypes: ["SINGLE_CHOICE", "ESSAY"], requiresCamera: false, requiresMicrophone: false, requiresIdentity: false, resultsVisibility: "HIDDEN" };
    case "aftergrading":
      return { title: `E2E After-grading exam ${runId}`, questionTypes: ["SINGLE_CHOICE", "ESSAY"], requiresCamera: false, requiresMicrophone: false, requiresIdentity: false, resultsVisibility: "AFTER_GRADING" };
    case "immediate":
      return { title: `E2E Immediate exam ${runId}`, questionTypes: ["SINGLE_CHOICE", "ESSAY"], requiresCamera: false, requiresMicrophone: false, requiresIdentity: false, resultsVisibility: "IMMEDIATE" };
  }
}

export interface AssignOptions {
  studentIds?: string[];
  groupIds?: string[];
  extraTimeMinutes?: number;
  accommodations?: { disabled_detectors?: string[]; note?: string };
}

/** Assigns students (already assigned ones are skipped by the server: X-Skipped-Count). */
export async function ensureAssigned(teacher: ApiClient, examId: string, options: AssignOptions | string[]): Promise<void> {
  const opts: AssignOptions = Array.isArray(options) ? { studentIds: options } : options;
  const body: Record<string, unknown> = {};
  if (opts.studentIds?.length) body.student_ids = opts.studentIds;
  if (opts.groupIds?.length) body.group_ids = opts.groupIds;
  if (opts.extraTimeMinutes !== undefined) body.extra_time_minutes = opts.extraTimeMinutes;
  if (opts.accommodations) body.accommodations = opts.accommodations;
  const result = await teacher.post(`/exams/${examId}/assignments`, body);
  if (![200, 201].includes(result.status)) throw new Error(`assign → ${result.status} ${result.text}`);
}

export async function ensureStaff(teacher: ApiClient, examId: string, userIds: string[], role: "TEACHER" | "PROCTOR"): Promise<void> {
  const current = await teacher.get<any[]>(`/exams/${examId}/staff`);
  const missing = userIds.filter((id) => !(current.json ?? []).some((row) => row.user_id === id && row.role === role));
  if (missing.length === 0) return;
  await teacher.must("POST", `/exams/${examId}/staff`, { user_ids: missing, role });
}

/** The main exam (UI-authored by 04 when possible) with the student assigned and the proctor as staff. */
export async function ensureBaseWorld(): Promise<void> {
  const teacherUser = await ensureReady("teacher");
  const proctor = await ensureUser("proctor");
  const student = await ensureReady("student");
  const teacher = apiAs(teacherUser);
  const main = await ensureExam(teacher, "idcheck", examOptions("idcheck"));
  await ensureAssigned(teacher, main.id, [student.id]);
  await ensureStaff(teacher, main.id, [proctor.id], "PROCTOR");
}

export interface AdminExamOptions {
  title: string;
  policyId?: string | null;
  studentIds: string[];
  proctorIds?: string[];
  durationMinutes?: number;
  questionTypes?: string[];
  extraTimeMinutes?: number;
  requiresCamera?: boolean;
}

/**
 * An exam owned by the administrator — the only role that may pin a policy version to an exam
 * (the policy picker needs policies.manage). Published, assigned and staffed through the API.
 */
export async function ensureAdminExam(key: string, options: AdminExamOptions): Promise<ExamRecord> {
  const world = loadWorld();
  if (world.exams[key]) return world.exams[key];
  const admin = ApiClient.admin();
  const questions = await ensureQuestions(apiAs(await ensureReady("teacher")));
  const now = Date.now();
  const types = options.questionTypes ?? ["SHORT_TEXT", "ESSAY"];
  const created = await admin.must("POST", "/exams", {
    title: options.title,
    description: `E2E ${key} (${world.runId})`,
    starts_at: iso(new Date(now - 5 * 60_000)),
    ends_at: iso(new Date(now + 3 * 3600_000)),
    duration_minutes: options.durationMinutes ?? 30,
    max_attempts: 1,
    question_ids: types.map((type) => questions[type].id),
    consent_version: "1.0",
    requires_camera: options.requiresCamera ?? false,
    requires_microphone: options.requiresCamera ?? false,
    requires_screen_share: false,
    requires_identity_check: false,
    policy_id: options.policyId ?? null,
  });
  await admin.must("POST", `/exams/${created.id}/publish`);
  await admin.must("POST", `/exams/${created.id}/assignments`, {
    student_ids: options.studentIds,
    ...(options.extraTimeMinutes ? { extra_time_minutes: options.extraTimeMinutes } : {}),
  });
  if (options.proctorIds?.length) await admin.must("POST", `/exams/${created.id}/staff`, { user_ids: options.proctorIds, role: "PROCTOR" });
  const recordValue: ExamRecord = { id: created.id, title: created.title, questionIds: types.map((type) => questions[type].id) };
  updateWorld((w) => {
    w.exams[key] = recordValue;
  });
  return recordValue;
}
