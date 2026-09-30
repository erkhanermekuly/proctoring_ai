/** Types of the accounts & security domain (docs/api/contracts.md, «Учётные записи (F1)»). */

import type { User } from "../../api";
import type { DetectorFlags } from "../types";

export interface MfaStatus {
  enabled: boolean;
  enabled_at: string | null;
  required: boolean;
  pending_setup: boolean;
  recovery_codes_remaining: number;
}

export interface MfaSetup {
  secret: string;
  otpauth_uri: string;
  qr_svg: string;
}

export interface RecoveryCodes {
  recovery_codes: string[];
}

export interface UserList {
  items: User[];
  total: number;
  limit: number;
  offset: number;
}

export interface TemporaryPassword {
  user_id: string;
  temporary_password: string;
  must_change_password: boolean;
}

export interface Group {
  id: string;
  name: string;
  code: string | null;
  external_id: string | null;
  /** Teacher who owns the group (null — administration group). */
  owner_id?: string | null;
  member_count: number;
  /** The current user may rename/delete the group and change its members. */
  can_manage?: boolean;
  created_at: string;
}

export interface GroupStudentCreated {
  user_id: string;
  email: string;
  full_name: string;
  group_id: string;
  temporary_password: string | null;
  must_change_password: boolean;
}

export interface FaceReferenceStatus {
  enrolled: boolean;
  required: boolean;
  enrolled_at: string | null;
  consent_version: string;
}

export interface GroupList {
  items: Group[];
  total: number;
  limit: number;
  offset: number;
}

export interface GroupMembersResult {
  group_id: string;
  added: number;
  already_members: number;
  member_count: number;
}

export interface ImportError {
  line: number;
  code: string;
  message: string;
  email?: string | null;
  field?: string | null;
}

export interface ImportCredential {
  email: string;
  full_name: string;
  temporary_password: string;
}

export interface ImportResult {
  dry_run: boolean;
  created: number;
  skipped: number;
  groups_created: number;
  memberships_added: number;
  errors: ImportError[];
  credentials: ImportCredential[];
}

/** `proctoring_policies.settings_json` (docs/api/contracts.md, «Политика прокторинга»). */
export interface PolicySettings {
  detectors: DetectorFlags;
  require_fullscreen: boolean;
  allow_copy_paste: boolean;
  offline_action: "CONTINUE" | "PAUSE" | "TERMINATE";
  offline_terminate_minutes: number;
  retention_days: number;
  /** CUSTOM risk profile only: signal → weight (0–1) over the rule defaults. */
  risk_weights: Record<string, number>;
}

export const DEFAULT_POLICY_SETTINGS: PolicySettings = {
  detectors: { face: true, objects: true, audio: true, head_pose: true, browser: true },
  require_fullscreen: true,
  allow_copy_paste: false,
  offline_action: "CONTINUE",
  offline_terminate_minutes: 15,
  retention_days: 30,
  risk_weights: {},
};

export interface PolicySettingsFieldError {
  field: string;
  type: string;
  message: string;
}

/** GET /integrations/{id}/sync-jobs: data received from the university connector. */
export interface SyncJob {
  id: string;
  status: string;
  direction: string;
  idempotency_key: string;
  counts: Record<string, number>;
  error_code: string | null;
  started_at: string;
  finished_at: string | null;
}

export const ROLE_CODES = ["STUDENT", "TEACHER", "PROCTOR", "EXAM_COMMITTEE", "ADMINISTRATOR"] as const;
export const PASSWORD_MIN_LENGTH = 6;
