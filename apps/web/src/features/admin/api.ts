/**
 * API администратора (ТЗ §10): пользователи и группы, политики, AI-профили и модели,
 * интеграции, аудит, мониторинг, retention и локализация.
 * Типы соответствуют схемам apps/api/app/schemas/*.
 */
import { api } from '@/shared/api/client';

export interface Paged<T> { items: T[]; total: number; page?: number; page_size?: number }

export interface AdminUser {
  id: string;
  organization_id?: string;
  email: string;
  username?: string | null;
  full_name: string;
  locale?: string;
  student_id: string | null;
  roles?: string[];
  role_codes?: string[];
  is_active: boolean;
  auth_provider: string;
  mfa_enabled: boolean;
  /** Есть ли эталонное фото для face verification (само фото — по праву biometrics:read). */
  has_reference_photo?: boolean;
  external_id?: string | null;
  department_id?: string | null;
  accommodations?: Record<string, unknown> | null;
  last_login_at?: string | null;
  created_at: string;
  groups?: { id?: string; code?: string; name?: string }[];
}

export interface GroupMember { user_id: string; email: string; full_name: string; student_id: string | null; is_active: boolean; joined_at: string }
export interface Group { id: string; name: string; code: string; source: string; department_id: string | null; external_id?: string | null; member_count?: number; created_at?: string }
export interface Department { id: string; name: string; code: string | null; parent_id: string | null; created_at?: string }

export interface Policy {
  id: string; name: string; version: string; mode: string;
  is_template: boolean; is_default: boolean; is_active: boolean;
  organization_id: string | null;
  detectors: Record<string, boolean>;
  thresholds: Record<string, unknown> | null;
  identity: Record<string, unknown> | null;
  evidence: Record<string, unknown> | null;
  offline: Record<string, unknown> | null;
  browser: Record<string, unknown> | null;
  privacy: Record<string, unknown> | null;
  inference: Record<string, unknown> | null;
  /** Чувствительность AI (слайдеры OpenProctorAI, ADR-022); фиксируется на старте сессии. */
  sensitivity?: Record<string, unknown> | null;
  ai_profile_id: string | null;
  created_by?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface AIModelVersion { id: string; model_id?: string; version: string; is_active: boolean; artifact_url: string | null; sha256?: string | null; size_bytes?: number | null; metrics: Record<string, unknown> | null; thresholds?: Record<string, unknown> | null; supported_backends?: unknown[] | null; released_at: string | null; notes?: string | null; created_at?: string }
export interface AIModel { id: string; code: string; name: string; task: string; runtime: string | null; vendor: string | null; description?: string | null; limitations: string | null; versions: AIModelVersion[]; active_version?: string | null }
export interface AIProfile { id: string; name: string; kind: string; version: string; rule_version: string | null; config: Record<string, unknown>; disabled_signals: string[] | null; is_active: boolean; is_default: boolean; is_system?: boolean; created_by: string | null; change_note: string | null; organization_id: string | null; created_at: string; updated_at?: string }

export interface AiCatalogEvent { type: string; signal: string; category: string; severity: string; detector?: string; family?: string; description_ru?: string }
export interface AiCatalogSignal { category: string; saturation_seconds?: number; confirmation_seconds?: number }
export interface AiCatalog { rule_version: string; events: AiCatalogEvent[]; signals: Record<string, AiCatalogSignal>; detectors: string[]; profiles: string[] }

export interface PreviewEvent { id?: string; event_type: string; started_at: number; ended_at?: number | null; confidence?: number; quality?: number; severity?: string | null; source?: string }
export interface RiskContribution { signal: string; s: number; q: number; w: number; contribution: number; event_ids?: string[] }
export interface RiskPreviewResult { at?: number; score: number; raw_score?: number; level: string; academic_score?: number; technical_score?: number; contributions: RiskContribution[]; interactions: { signals: string[]; gamma: number; contribution: number }[]; technical: RiskContribution[]; unconfirmed: RiskContribution[]; profile_version?: string; rule_version?: string; evidence_trigger?: boolean }
export interface RiskPreviewOut { profile: Record<string, unknown>; result: RiskPreviewResult; incidents: Record<string, unknown>[]; timeline: Record<string, unknown>[] }

export interface Connection { id: string; provider: string; name: string; config: Record<string, unknown>; secret_ref: string | null; has_secret?: boolean; is_enabled: boolean; status: string; status_message: string | null; last_sync_at: string | null; schedule_cron?: string | null; created_at?: string; updated_at?: string }
export interface ConnectionTest { ok: boolean; provider?: string; status?: string; message?: string | null; details?: Record<string, unknown> | null }
export interface SyncJob { id: string; connection_id?: string; job_type: string; status: string; started_at: string | null; finished_at: string | null; stats: Record<string, unknown> | null; error: string | null; created_at: string }

export interface AuditRow { seq: number; actor_id: string | null; actor_role: string | null; action: string; object_type: string; object_id: string | null; old_values: Record<string, unknown> | null; new_values: Record<string, unknown> | null; details?: Record<string, unknown> | null; ip: string | null; user_agent?: string | null; created_at: string; prev_hash?: string | null; entry_hash: string }
export interface AuditVerify { ok: boolean; checked: number; first_seq: number | null; last_seq: number | null; broken_at_seq: number | null; verified_at: string }

export interface ComponentStatus { name: string; status: string; detail?: string | null; latency_ms?: number | null }
export interface MonitoringStatus { status: string; version: string; environment: string; server_time: string; components: ComponentStatus[]; active_sessions: number; ws_connections: number | null; sessions_by_status: Record<string, number> }
export interface QueuesStatus { broker: string; queues: { queue: string; depth: number | null }[]; backlog: Record<string, number> }
export interface StorageStatus { storage: string; endpoint_configured?: boolean; buckets: { name: string; bucket: string; used_bytes: number | null; status: string }[]; media: Record<string, unknown>; retention?: Record<string, unknown>[] }
export interface AdminSummary { organization_id: string; version: string; environment: string; saas_mode: boolean; users: Record<string, number>; exams: Record<string, number>; sessions: Record<string, number>; incidents: Record<string, number>; appeals: Record<string, number>; notifications: Record<string, number>; integrations: Record<string, unknown>[]; policies: Record<string, number>; ai_profiles: Record<string, number>; server_time: string }

export interface ImportResult { created: number; updated: number; skipped: number; groups_created?: number; errors: { line: number; email?: string | null; error: string }[] }
export interface Setting { key: string; value: unknown; is_secret: boolean; scope?: string; updated_by?: string | null; updated_at?: string | null }
export interface RetentionRule { target: string; days: number; keep_confirmed_incidents?: boolean; legal_hold_days?: number | null; min_quality?: number | null; scope?: string }
export interface ConsentNotice { version: string; text: Record<string, string>; scopes?: string[]; updated_at?: string | null }
export interface LocalizationOverview { locales: string[]; default_locale: string; overrides: Record<string, Record<string, string>>; entries: { locale: string; key: string; value: string }[] }

type Query = Record<string, string | number | boolean | undefined>;
const list = <T,>(r: Paged<T> | T[]): Paged<T> => (Array.isArray(r) ? { items: r, total: r.length } : r);
const clean = (q: Query): Query => Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined && v !== ''));

/** Ссылки на внешние панели наблюдаемости (ТЗ §25); переопределяются настройками организации. */
export const OBSERVABILITY_DEFAULTS = { grafana: 'http://localhost:3031', prometheus: 'http://localhost:9091' };

export const adminApi = {
  // ── мониторинг (ТЗ §25)
  status: () => api.get<MonitoringStatus>('/monitoring/status'),
  storage: () => api.get<StorageStatus>('/monitoring/storage').catch(() => null),
  queues: () => api.get<QueuesStatus>('/monitoring/queues').catch(() => null),
  summary: () => api.get<AdminSummary>('/admin/summary').catch(() => null),

  // ── пользователи (ТЗ §10)
  users: (q: Query) => api.get<Paged<AdminUser> | AdminUser[]>('/users', { query: clean(q) }).then(list),
  createUser: (b: Record<string, unknown>) => api.post<AdminUser & { temporary_password?: string }>('/users', b),
  updateUser: (id: string, b: Record<string, unknown>) => api.patch<AdminUser>(`/users/${id}`, b),
  setRoles: (id: string, add: string[], remove: string[]) => api.post<AdminUser>(`/users/${id}/roles`, { add, remove }),
  deactivate: (id: string) => api.post<AdminUser>(`/users/${id}/deactivate`),
  activate: (id: string) => api.post<AdminUser>(`/users/${id}/activate`),
  resetPassword: (id: string) => api.post<{ user_id?: string; temporary_password?: string; password?: string }>(`/users/${id}/reset-password`),
  importUsers: (file: File, defaultRole = 'student') => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post<ImportResult>(`/users/import?default_role=${encodeURIComponent(defaultRole)}`, fd);
  },
  // эталонное фото (ТЗ §12, §22): отдельные права biometrics:read / biometrics:manage, всё в аудите
  referencePhoto: (id: string) => api.get<Blob>(`/users/${id}/reference-photo`),
  setReferencePhoto: (id: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.put<AdminUser>(`/users/${id}/reference-photo`, fd);
  },
  deleteReferencePhoto: (id: string) => api.delete<AdminUser>(`/users/${id}/reference-photo`),
  userAudit: (id: string) => api.get<Paged<AuditRow> | AuditRow[]>(`/users/${id}/audit`, { query: { limit: 50 } }).then(list),

  // ── группы и подразделения
  groups: (q: Query = {}) => api.get<Paged<Group> | Group[]>('/organizations/groups', { query: clean({ page_size: 200, ...q }) }).then(list),
  createGroup: (b: Record<string, unknown>) => api.post<Group>('/organizations/groups', b),
  updateGroup: (id: string, b: Record<string, unknown>) => api.patch<Group>(`/organizations/groups/${id}`, b),
  members: (gid: string) => api.get<Paged<GroupMember> | GroupMember[]>(`/organizations/groups/${gid}/members`).then(list),
  addMembers: (gid: string, userIds: string[]) => api.post(`/organizations/groups/${gid}/members`, { user_ids: userIds }),
  removeMember: (gid: string, uid: string) => api.delete(`/organizations/groups/${gid}/members/${uid}`),
  departments: () => api.get<Paged<Department> | Department[]>('/organizations/departments').then(list),
  createDepartment: (b: Record<string, unknown>) => api.post<Department>('/organizations/departments', b),

  // ── политики (ТЗ §10, §22)
  policies: () => api.get<Paged<Policy> | Policy[]>('/policies', { query: { include_inactive: true } }).then(list),
  createPolicy: (b: Record<string, unknown>) => api.post<Policy>('/policies', b),
  updatePolicy: (id: string, b: Record<string, unknown>) => api.patch<Policy>(`/policies/${id}`, b),
  setDefaultPolicy: (id: string) => api.post<Policy>(`/policies/${id}/set-default`),
  /** История изменений политики берётся из audit log (ТЗ §22). */
  policyHistory: (id: string) => api.get<Paged<AuditRow> | AuditRow[]>('/audit', { query: { object_type: 'policy', object_id: id, page_size: 20 } }).then(list).catch(() => ({ items: [] as AuditRow[], total: 0 })),

  // ── AI (ТЗ §15)
  models: () => api.get<Paged<AIModel> | AIModel[]>('/ai/models').then(list),
  addVersion: (mid: string, b: Record<string, unknown>) => api.post<AIModelVersion>(`/ai/models/${mid}/versions`, b),
  activateVersion: (mid: string, vid: string) => api.post<AIModelVersion>(`/ai/models/${mid}/versions/${vid}/activate`),
  profiles: () => api.get<Paged<AIProfile> | AIProfile[]>('/ai/profiles').then(list),
  createProfile: (b: Record<string, unknown>) => api.post<AIProfile>('/ai/profiles', b),
  updateProfile: (id: string, b: Record<string, unknown>) => api.patch<AIProfile>(`/ai/profiles/${id}`, b),
  setDefaultProfile: (id: string) => api.post<AIProfile>(`/ai/profiles/${id}/set-default`),
  previewProfile: (id: string, events: PreviewEvent[]) => api.post<RiskPreviewOut>(`/ai/profiles/${id}/preview`, { events }),
  catalog: () => api.get<AiCatalog>('/ai/catalog'),

  // ── интеграции (ТЗ §19)
  connections: () => api.get<Paged<Connection> | Connection[]>('/integrations/connections').then(list),
  createConnection: (b: Record<string, unknown>) => api.post<Connection>('/integrations/connections', b),
  updateConnection: (id: string, b: Record<string, unknown>) => api.patch<Connection>(`/integrations/connections/${id}`, b),
  deleteConnection: (id: string) => api.delete(`/integrations/connections/${id}`),
  testConnection: (id: string) => api.post<ConnectionTest>(`/integrations/connections/${id}/test`),
  platonusSync: (scope: string, connection_id?: string) => api.post<SyncJob>('/integrations/platonus/sync', { scope, connection_id }, { idempotencyKey: `platonus-${scope}-${Date.now()}` }),
  ldapSync: (connection_id?: string) => api.post<SyncJob>('/integrations/ldap/sync', { connection_id }, { idempotencyKey: `ldap-${Date.now()}` }),
  syncJobs: (q: Query = {}) => api.get<Paged<SyncJob> | SyncJob[]>('/integrations/sync-jobs', { query: clean({ page_size: 25, ...q }) }).then(list).catch(() => ({ items: [] as SyncJob[], total: 0 })),

  // ── аудит (ТЗ §22)
  audit: (q: Query) => api.get<Paged<AuditRow> | AuditRow[]>('/audit', { query: clean(q) }).then(list),
  auditVerify: () => api.get<AuditVerify>('/audit/verify'),
  auditExport: async (fmt: 'csv' | 'json', q: Query = {}) => {
    const blob = await api.get<Blob>('/audit/export', { query: clean({ format: fmt, ...q }) });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `audit.${fmt}`;
    a.click();
    URL.revokeObjectURL(url);
  },

  // ── настройки, retention, уведомление о прокторинге
  settings: () => api.get<Setting[] | { settings?: Setting[]; items?: Setting[] }>('/admin/settings').then((r) => (Array.isArray(r) ? r : (r.settings ?? r.items ?? []))),
  putSettings: (settings: { key: string; value: unknown; is_secret?: boolean }[]) => api.put<Setting[]>('/admin/settings', { settings }),
  retention: () => api.get<RetentionRule[] | { rules?: RetentionRule[]; items?: RetentionRule[] }>('/admin/retention').then((r) => (Array.isArray(r) ? r : (r.rules ?? r.items ?? []))),
  putRetention: (rules: RetentionRule[]) => api.put<RetentionRule[]>('/admin/retention', { rules }),
  consent: () => api.get<ConsentNotice>('/admin/consent-notice'),
  putConsent: (b: ConsentNotice) => api.put<ConsentNotice>('/admin/consent-notice', b),

  // ── локализация
  localization: () => api.get<LocalizationOverview>('/localization'),
  localeStrings: (loc: string) => api.get<{ strings?: Record<string, string> } & Record<string, unknown>>(`/localization/${loc}`).then((r) => (r.strings ?? (r as Record<string, string>))),
  putLocaleStrings: (loc: string, strings: Record<string, string>) => api.put(`/localization/${loc}`, { strings }),
  deleteLocaleString: (loc: string, key: string) => api.delete(`/localization/${loc}/${key.split('/').map(encodeURIComponent).join('/')}`),
};
