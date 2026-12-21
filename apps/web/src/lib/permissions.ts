import type { User } from "../api";

/**
 * Permission codes as defined by the API bootstrap. The server is the trust
 * boundary; this map is only a UI fallback when `/auth/me` carries no
 * `permissions` array.
 */
export const PERMISSIONS = {
  usersRead: "users.read",
  usersCreate: "users.create",
  usersRolesManage: "users.roles.manage",
  usersManage: "users.manage",
  groupsManage: "groups.manage",
  groupsManageOwn: "groups.manage.own",
  auditRead: "audit.read",
  questionsManage: "questions.manage",
  examsManage: "exams.manage",
  examsGrade: "exams.grade",
  examsRead: "exams.read",
  examsOversee: "exams.oversee",
  sessionsSelf: "sessions.self",
  proctoringReview: "proctoring.review",
  proctoringControl: "proctoring.control",
  identityReview: "identity.review",
  identityEnroll: "identity.enroll",
  appealsResolve: "appeals.resolve",
  policiesManage: "policies.manage",
  reportsRead: "reports.read",
  integrationsManage: "integrations.manage",
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

const ALL_PERMISSIONS = Object.values(PERMISSIONS) as Permission[];

export const ROLE_PERMISSIONS: Record<string, Permission[]> = {
  STUDENT: ["exams.read", "sessions.self"],
  TEACHER: [
    "users.read",
    "groups.manage.own",
    "questions.manage",
    "exams.manage",
    "exams.grade",
    "identity.enroll",
    "proctoring.review",
    "proctoring.control",
    "reports.read",
  ],
  // Проктор и экзаменационная комиссия — одна роль надзора (см. app.bootstrap.ROLE_PERMISSIONS).
  PROCTOR: [
    "users.read",
    "proctoring.review",
    "proctoring.control",
    "identity.review",
    "appeals.resolve",
    "audit.read",
    "reports.read",
    "exams.oversee",
  ],
  ADMINISTRATOR: ALL_PERMISSIONS,
  EXAM_COMMITTEE: [
    "users.read",
    "proctoring.review",
    "proctoring.control",
    "identity.review",
    "appeals.resolve",
    "audit.read",
    "reports.read",
    "exams.oversee",
  ],
};

export function permissionsOf(user: User | null | undefined): Set<string> {
  if (!user) return new Set();
  if (Array.isArray(user.permissions) && user.permissions.length > 0) {
    return new Set(user.permissions);
  }
  return new Set(user.roles.flatMap((role) => ROLE_PERMISSIONS[role.code] ?? []));
}

export function can(user: User | null | undefined, ...codes: string[]): boolean {
  const granted = permissionsOf(user);
  return codes.some((code) => granted.has(code));
}

export function hasRole(user: User | null | undefined, ...codes: string[]): boolean {
  return Boolean(user?.roles.some((role) => codes.includes(role.code)));
}
