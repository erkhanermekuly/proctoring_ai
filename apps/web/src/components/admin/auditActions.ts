/**
 * Коды действий журнала аудита, которые пишет сервер, по разделам фильтра «Действие».
 *
 * Сервер фильтрует `action` по префиксу: префикс раздела выбирает все его действия, полный
 * код — одно действие (ни один код не является началом другого). Полноту списка, подписи
 * `audit.actions.*` во всех языках и отсутствие пересечений разделов проверяет
 * apps/api/tests/test_ux1_audit_labels.py: новый `add_audit_log(action=...)` без записи здесь
 * и перевода в locales/<язык>/admin.json роняет тест.
 */
export interface AuditFamily {
  /** Подпись раздела: `audit.families.<key>`. */
  key: string;
  /** Префикс кода для варианта «все действия раздела». */
  prefix: string;
  actions: readonly string[];
}

export const AUDIT_FAMILIES: readonly AuditFamily[] = [
  {
    key: "organization",
    prefix: "organization.",
    actions: ["organization.settings.updated"],
  },
  {
    key: "auth",
    prefix: "auth.",
    actions: [
      "auth.email_code_sent",
      "auth.login_succeeded",
      "auth.login_failed",
      "auth.mfa_challenge_issued",
      "auth.mfa_failed",
      "auth.token_refreshed",
      "auth.refresh_reuse_detected",
      "auth.logout",
      "auth.lms_launch",
    ],
  },
  {
    key: "account",
    prefix: "account.",
    actions: [
      "account.email_changed",
      "account.password_changed",
      "account.mfa_setup_started",
      "account.mfa_enabled",
      "account.mfa_disabled",
      "account.mfa_recovery_codes_regenerated",
      "account.face_enrolled",
    ],
  },
  {
    key: "user",
    // «user» без точки: раздел включает и импорт `users.imported`.
    prefix: "user",
    actions: [
      "user.created",
      "user.updated",
      "user.roles_updated",
      "user.disabled",
      "user.enabled",
      "user.password_reset",
      "user.mfa_reset",
      "user.face_reset",
      "user.deleted",
      "user.archived",
      "users.imported",
    ],
  },
  {
    key: "group",
    prefix: "group.",
    actions: [
      "group.created",
      "group.updated",
      "group.deleted",
      "group.members_added",
      "group.member_removed",
      "group.students_imported",
    ],
  },
  { key: "policy", prefix: "policy.", actions: ["policy.version_created", "policy.activated", "policy.deactivated"] },
  { key: "integration", prefix: "integration.", actions: ["integration.created", "integration.platonus_synced"] },
  {
    key: "lms",
    prefix: "lms.",
    actions: ["lms.client_created", "lms.client_updated", "lms.client_secret_rotated", "lms.exam_synced", "lms.launch_issued"],
  },
  { key: "system", prefix: "system.", actions: ["system.bootstrap_admin_created"] },
  {
    key: "exam",
    prefix: "exam.",
    actions: [
      "exam.created",
      "exam.updated",
      "exam.published",
      "exam.archived",
      "exam.assigned",
      "exam.assignment_updated",
      "exam.assignment_deleted",
      "exam.group_unassigned",
      "exam.retake_granted",
      "exam.staff_added",
      "exam.staff_removed",
    ],
  },
  {
    key: "question",
    // «question» без точки: раздел включает и банки `question_bank.*`.
    prefix: "question",
    actions: [
      "question_bank.created",
      "question_bank.updated",
      "question_bank.imported",
      "question_bank.generation_requested",
      "question_bank.exported",
      "question.created",
      "question.updated",
      "question.duplicated",
      "question.deleted",
      "question.restored",
      "question.attachment_added",
      "question.attachment_deleted",
    ],
  },
  {
    key: "session",
    prefix: "session.",
    actions: [
      "session.created",
      "session.consent_accepted",
      "session.identity_captured",
      "session.identity_recaptured",
      "session.started",
      "session.answer_file_uploaded",
      "session.temp_offline",
      "session.resumed",
      "session.submitted",
      "session.auto_submitted",
      "session.window_closed",
      "session.terminated",
      "session.reopened",
    ],
  },
  { key: "answer", prefix: "answer.", actions: ["answer.manually_graded", "answer.grade_overridden"] },
  { key: "proctor", prefix: "proctor.", actions: ["proctor.message_sent", "proctor.live_view_started"] },
  {
    key: "incident",
    prefix: "incident.",
    actions: ["incident.created_manually", "incident.reviewed", "incident.escalated", "incident.appealed", "incident.appeal_resolved"],
  },
  { key: "appeal", prefix: "appeal.", actions: ["appeal.viewed"] },
  {
    key: "identity",
    prefix: "identity.",
    actions: [
      "identity.listed",
      "identity.download_url_issued",
      "identity.reference_url_issued",
      "identity.reviewed",
      "identity.confirmed_locally",
      "identity.confirmed_in_person",
      "identity.admission_expired",
      "identity.document_rechecked",
      "identity.hybrid_verified",
      "identity.hybrid_attempt",
      "identity.reference_registered",
    ],
  },
  {
    key: "device_enrollment",
    prefix: "device_enrollment.",
    actions: ["device_enrollment.created", "device_enrollment.confirmed", "device_enrollment.revoked"],
  },
  { key: "evidence", prefix: "evidence.", actions: ["evidence.uploaded", "evidence.listed", "evidence.download_url_issued", "evidence.recording_listed"] },
  { key: "media", prefix: "media.", actions: ["media.accessed"] },
  {
    key: "report",
    prefix: "report.",
    actions: [
      "report.session_viewed",
      "report.exam_sessions_viewed",
      "report.exam_stats_viewed",
      "report.exam_exported",
      "report.gradebook_viewed",
      "report.gradebook_exported",
    ],
  },
];

/** Типы объектов журнала (`object_type`); `answer`, `identity`, `media` — доступ к файлам по ссылке. */
export const AUDIT_OBJECT_TYPES = [
  "user",
  "group",
  "organization",
  "refresh_token_family",
  "proctoring_policy",
  "integration_connection",
  "integration_sync_job",
  "lms_client",
  "exam",
  "exam_assignment",
  "exam_session",
  "question",
  "question_bank",
  "student_answer",
  "proctoring_incident",
  "appeal",
  "evidence",
  "identity_check",
  "device_enrollment",
  "face_reference",
  "answer",
  "identity",
  "media",
] as const;

export interface AuditDateRange {
  /** Начало первого дня (местное время пользователя) в UTC ISO; нет даты — нет фильтра. */
  createdFrom?: string;
  /** Конец последнего дня (23:59:59.999 местного времени) в UTC ISO. */
  createdTo?: string;
  /** «С» позже «по»: запрос не выполняется, форма показывает подсказку. */
  invalid: boolean;
}

function localDay(value: string, end: boolean): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]) - 1, Number(match[3])];
  const date = end ? new Date(year, month, day, 23, 59, 59, 999) : new Date(year, month, day, 0, 0, 0, 0);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Даты полей `<input type="date">` → границы `created_from` / `created_to` для API (UTC). */
export function auditDateRange(from: string, to: string): AuditDateRange {
  const start = localDay(from, false);
  const end = localDay(to, true);
  return {
    createdFrom: start?.toISOString(),
    createdTo: end?.toISOString(),
    invalid: Boolean(start && end && start.getTime() > end.getTime()),
  };
}
