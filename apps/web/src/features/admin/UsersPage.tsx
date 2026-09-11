/**
 * Пользователи и роли (ТЗ §10): поиск с сохранением фильтров в URL, массовые операции
 * с прогрессом, карточка пользователя, импорт CSV с разбором результата.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { adminApi, type AdminUser, type ImportResult } from './api';
import { useApi } from '@/shared/hooks/useApi';
import { useBulkAction, useDebounced, useUrlState } from './hooks';
import { Avatar, Chips, Confirm, CopyValue } from './ui';
import { PageHeader, Card, EmptyState } from '@/shared/ui/Card';
import { Table } from '@/shared/ui/Table';
import { Button } from '@/shared/ui/Button';
import { Modal } from '@/shared/ui/Modal';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { Badge } from '@/shared/ui/Badge';
import { Icon } from '@/shared/ui/Icon';
import { ProgressBar } from '@/shared/ui/ProgressRing';
import { TableSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';
import { ApiError } from '@/shared/api/client';
import { useAuth } from '@/app/auth/store';

const ROLES = ['student', 'teacher', 'proctor', 'committee', 'admin'];
const LOCALES = ['ru', 'kk', 'en'];
const PAGE_SIZE = 25;
const rolesOf = (u: AdminUser) => u.roles ?? u.role_codes ?? [];

type BulkKind = 'activate' | 'deactivate' | 'role';

export function UsersPage() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { get, set } = useUrlState({ role: '', status: '', provider: '', page: '1' });
  const [searchInput, setSearchInput] = useState(() => get('q'));
  const search = useDebounced(searchInput);
  const role = get('role');
  const statusFilter = get('status');
  const provider = get('provider');
  const page = Math.max(1, Number(get('page')) || 1);

  const { data, loading, error, reload } = useApi(
    () => adminApi.users({ search: search || undefined, role: role || undefined, is_active: statusFilter ? statusFilter === 'active' : undefined, page, page_size: PAGE_SIZE }),
    [search, role, statusFilter, page],
  );

  const rows = useMemo(() => (data?.items ?? []).filter((u) => !provider || u.auth_provider === provider), [data, provider]);
  const providers = useMemo(() => Array.from(new Set((data?.items ?? []).map((u) => u.auth_provider))).sort(), [data]);

  const [selected, setSelected] = useState<string[]>([]);
  const [bulk, setBulk] = useState<{ kind: BulkKind; role?: string } | null>(null);
  const [bulkRole, setBulkRole] = useState('proctor');
  const { progress, run } = useBulkAction();

  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<AdminUser | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  const selectedUsers = rows.filter((u) => selected.includes(u.id));
  const allChecked = rows.length > 0 && selected.length >= rows.length;

  function toggle(id: string) {
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  }

  async function applyBulk() {
    if (!bulk) return;
    const items = selectedUsers;
    const fn =
      bulk.kind === 'activate'
        ? (u: AdminUser) => adminApi.activate(u.id)
        : bulk.kind === 'deactivate'
          ? (u: AdminUser) => adminApi.deactivate(u.id)
          : (u: AdminUser) => adminApi.setRoles(u.id, [bulkRole], []);
    const res = await run(items, fn);
    setBulk(null);
    setSelected([]);
    await reload();
    if (res.failed > 0) toast.warning(t('users.bulkDone', { done: res.done, failed: res.failed }), t('users.bulkPartial'));
    else toast.success(t('users.bulkDone', { done: res.done, failed: 0 }));
  }

  async function single(fn: () => Promise<unknown>, ok: string) {
    try {
      await fn();
      await reload();
      toast.success(ok);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    }
  }

  return (
    <div className="page">
      <PageHeader
        title={t('users.title')}
        subtitle={t('users.subtitle')}
        actions={
          <>
            <Button icon="upload" onClick={() => setImportOpen(true)}>
              {t('users.import')}
            </Button>
            <Button variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>
              {t('users.new')}
            </Button>
          </>
        }
      />

      <Card>
        <div className="stack">
          <div className="row gap wrap">
            <div className="input-affix" style={{ minWidth: 280 }}>
              <input
                value={searchInput}
                onChange={(e) => {
                  setSearchInput(e.target.value);
                  set({ q: e.target.value, page: 1 });
                }}
                placeholder={t('users.search')}
                aria-label={t('users.search')}
                type="search"
              />
            </div>
            <Chips
              ariaLabel={t('users.filterRole')}
              value={role}
              onChange={(v) => set({ role: v, page: 1 })}
              options={[{ value: '', label: t('users.allRoles') }, ...ROLES.map((r) => ({ value: r, label: t(`common:roles.${r}`) }))]}
            />
            <Chips
              ariaLabel={t('users.filterStatus')}
              value={statusFilter}
              onChange={(v) => set({ status: v, page: 1 })}
              options={[
                { value: '', label: t('common:common.all') },
                { value: 'active', label: t('users.statusActive') },
                { value: 'inactive', label: t('users.statusInactive') },
              ]}
            />
            {providers.length > 1 && (
              <Chips
                ariaLabel={t('users.filterProvider')}
                value={provider}
                onChange={(v) => set({ provider: v })}
                options={[{ value: '', label: t('users.allProviders') }, ...providers.map((p) => ({ value: p, label: p }))]}
              />
            )}
          </div>

          {selected.length > 0 && (
            <div className="row gap wrap between" style={{ background: 'var(--surface-2)', borderRadius: 'var(--r-md)', padding: 'var(--s-3)' }}>
              <span className="small">
                <strong>{t('users.selected', { n: selected.length })}</strong>
              </span>
              <div className="row gap wrap">
                <Button size="sm" variant="success" icon="check" onClick={() => setBulk({ kind: 'activate' })}>
                  {t('users.activate')}
                </Button>
                <Button size="sm" variant="danger" icon="close" onClick={() => setBulk({ kind: 'deactivate' })}>
                  {t('users.deactivate')}
                </Button>
                <select value={bulkRole} onChange={(e) => setBulkRole(e.target.value)} aria-label={t('users.assignRole')} style={{ width: 'auto' }}>
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {t(`common:roles.${r}`)}
                    </option>
                  ))}
                </select>
                <Button size="sm" onClick={() => setBulk({ kind: 'role' })}>
                  {t('users.assignRole')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected([])}>
                  {t('common:common.cancel')}
                </Button>
              </div>
            </div>
          )}

          {progress.running && (
            <div>
              <ProgressBar value={progress.total ? (progress.done + progress.failed) / progress.total : 0} ariaLabel={t('users.bulkProgress')} />
              <p className="muted small">{t('users.bulkProgressText', { done: progress.done + progress.failed, total: progress.total })}</p>
            </div>
          )}

          {error && <Alert kind="error" title={error.message} />}
          {loading && !data && <TableSkeleton rows={6} />}

          {!loading && rows.length === 0 ? (
            <EmptyState title={t('users.emptyTitle')} action={<Button variant="primary" icon="plus" onClick={() => setCreateOpen(true)}>{t('users.new')}</Button>}>
              {t('users.emptyBody')}
            </EmptyState>
          ) : (
            <Table
              rows={rows}
              caption={t('users.title')}
              columns={[
                {
                  key: 'select',
                  width: '38px',
                  title: (
                    <input
                      type="checkbox"
                      checked={allChecked}
                      onChange={(e) => setSelected(e.target.checked ? rows.map((u) => u.id) : [])}
                      aria-label={t('users.selectAll')}
                    />
                  ),
                  render: (u) => <input type="checkbox" checked={selected.includes(u.id)} onChange={() => toggle(u.id)} aria-label={t('users.selectOne', { name: u.full_name })} />,
                },
                {
                  key: 'full_name',
                  title: t('users.fullName'),
                  render: (u) => (
                    <span className="row gap-sm">
                      <Avatar name={u.full_name} size={30} />
                      <span>
                        <button type="button" className="link" onClick={() => setEditing(u)}>
                          {u.full_name}
                        </button>
                        <span className="muted small" style={{ display: 'block' }}>{u.email}</span>
                      </span>
                    </span>
                  ),
                },
                { key: 'student_id', title: t('users.studentId'), render: (u) => (u.student_id ? <CopyValue value={u.student_id} label={t('users.copyStudentId')} /> : '—') },
                {
                  key: 'roles',
                  title: t('users.roles'),
                  render: (u) => (
                    <span className="row gap-sm wrap">
                      {rolesOf(u).map((r) => (
                        <Badge key={r} tone={r === 'admin' ? 'warning' : 'info'}>
                          {t(`common:roles.${r}`, { defaultValue: r })}
                        </Badge>
                      ))}
                    </span>
                  ),
                },
                {
                  key: 'provider',
                  title: t('users.provider'),
                  render: (u) => (
                    <span className="small">
                      {u.auth_provider}
                      {u.mfa_enabled && (
                        <Badge tone="success" title={t('users.mfaOn')}>
                          MFA
                        </Badge>
                      )}
                    </span>
                  ),
                },
                { key: 'last_login', title: t('users.lastLogin'), render: (u) => <span className="small nowrap">{fmtDateTime(u.last_login_at)}</span> },
                { key: 'active', title: t('common:common.status'), render: (u) => <Badge tone={u.is_active ? 'success' : 'danger'} dot>{u.is_active ? t('users.statusActive') : t('users.statusInactive')}</Badge> },
                {
                  key: 'actions',
                  title: t('common:common.actions'),
                  align: 'right',
                  render: (u) => (
                    <span className="row gap-sm end">
                      <Button size="sm" icon="edit" onClick={() => setEditing(u)} aria-label={t('users.edit', { name: u.full_name })} />
                      <Button
                        size="sm"
                        variant={u.is_active ? 'danger' : 'success'}
                        onClick={() => void single(() => (u.is_active ? adminApi.deactivate(u.id) : adminApi.activate(u.id)), u.is_active ? t('users.deactivated') : t('users.activated'))}
                      >
                        {u.is_active ? t('users.deactivate') : t('users.activate')}
                      </Button>
                    </span>
                  ),
                },
              ]}
            />
          )}

          <div className="row gap between">
            <span className="small muted">{t('common:common.total')}: {data?.total ?? 0}</span>
            <span className="row gap-sm">
              <Button size="sm" icon="chevron-left" disabled={page <= 1} onClick={() => set({ page: page - 1 })} aria-label={t('common:common.previous')} />
              <span className="small">{t('common:common.page')} {page}</span>
              <Button size="sm" icon="chevron-right" disabled={(data?.items.length ?? 0) < PAGE_SIZE} onClick={() => set({ page: page + 1 })} aria-label={t('common:common.next')} />
            </span>
          </div>
        </div>
      </Card>

      <Confirm
        open={Boolean(bulk)}
        title={bulk?.kind === 'deactivate' ? t('users.confirmDeactivateTitle') : bulk?.kind === 'activate' ? t('users.confirmActivateTitle') : t('users.confirmRoleTitle')}
        description={
          bulk?.kind === 'deactivate'
            ? t('users.confirmDeactivateBody', { n: selected.length })
            : bulk?.kind === 'activate'
              ? t('users.confirmActivateBody', { n: selected.length })
              : t('users.confirmRoleBody', { n: selected.length, role: t(`common:roles.${bulkRole}`) })
        }
        confirmLabel={t('common:common.confirm')}
        tone={bulk?.kind === 'deactivate' ? 'danger' : 'primary'}
        busy={progress.running}
        onConfirm={() => void applyBulk()}
        onClose={() => setBulk(null)}
      />

      <CreateUserModal open={createOpen} onClose={() => setCreateOpen(false)} onCreated={() => void reload()} />
      <ImportModal open={importOpen} onClose={() => setImportOpen(false)} onDone={() => void reload()} />
      {editing && <EditUserModal user={editing} onClose={() => setEditing(null)} onChanged={(u) => { setEditing(u); void reload(); }} />}
    </div>
  );
}

function CreateUserModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const [form, setForm] = useState({ email: '', full_name: '', student_id: '', password: '', locale: 'ru', roles: ['student'] as string[] });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const u = await adminApi.createUser({ ...form, student_id: form.student_id || null, password: form.password || undefined });
      toast.success(t('users.created'), u.temporary_password ? t('users.tempPassword', { p: u.temporary_password }) : undefined);
      setForm({ email: '', full_name: '', student_id: '', password: '', locale: 'ru', roles: ['student'] });
      onCreated();
      onClose();
    } catch (e2) {
      setErr(e2 instanceof ApiError ? e2.message : t('common:errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} title={t('users.new')} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        {err && <Alert kind="error" title={err} />}
        <Field label={t('users.email')} htmlFor="u-email" required>
          <input id="u-email" type="email" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        </Field>
        <Field label={t('users.fullName')} htmlFor="u-name" required>
          <input id="u-name" required value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} />
        </Field>
        <Field label={t('users.studentId')} htmlFor="u-sid" hint={t('users.studentIdHint')}>
          <input id="u-sid" value={form.student_id} onChange={(e) => setForm({ ...form, student_id: e.target.value })} />
        </Field>
        <Field label={t('users.locale')} htmlFor="u-loc">
          <select id="u-loc" value={form.locale} onChange={(e) => setForm({ ...form, locale: e.target.value })}>
            {LOCALES.map((l) => (
              <option key={l} value={l}>
                {t(`users.lang.${l}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('users.password')} htmlFor="u-pass" hint={t('users.passwordHint')}>
          <input id="u-pass" type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        </Field>
        <fieldset className="stack stack--tight">
          <legend className="field__label">{t('users.roles')}</legend>
          {ROLES.map((r) => (
            <label key={r} className="check small">
              <input
                type="checkbox"
                checked={form.roles.includes(r)}
                onChange={(e) => setForm({ ...form, roles: e.target.checked ? [...form.roles, r] : form.roles.filter((x) => x !== r) })}
              />
              {t(`common:roles.${r}`)}
            </label>
          ))}
        </fieldset>
        <Button type="submit" variant="primary" loading={busy}>
          {t('common:common.create')}
        </Button>
      </form>
    </Modal>
  );
}

function EditUserModal({ user, onClose, onChanged }: { user: AdminUser; onClose: () => void; onChanged: (u: AdminUser) => void }) {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const [form, setForm] = useState({ full_name: user.full_name, email: user.email, student_id: user.student_id ?? '', locale: user.locale ?? 'ru' });
  const [busy, setBusy] = useState(false);
  const [temp, setTemp] = useState<string | null>(null);
  const dirty = form.full_name !== user.full_name || form.email !== user.email || (form.student_id || null) !== user.student_id || form.locale !== (user.locale ?? 'ru');
  const { data: audit } = useApi(() => adminApi.userAudit(user.id).catch(() => ({ items: [], total: 0 })), [user.id]);

  async function save() {
    setBusy(true);
    try {
      const u = await adminApi.updateUser(user.id, { full_name: form.full_name, email: form.email, student_id: form.student_id || null, locale: form.locale });
      toast.success(t('users.saved'));
      onChanged(u);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  async function toggleRole(r: string, on: boolean) {
    try {
      const u = await adminApi.setRoles(user.id, on ? [r] : [], on ? [] : [r]);
      onChanged(u);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    }
  }

  return (
    <Modal
      open
      title={user.full_name}
      onClose={onClose}
      size="lg"
      footer={
        <div className="row gap between">
          <span className="small muted">{dirty ? t('common.unsaved') : ''}</span>
          <span className="row gap">
            <Button onClick={onClose}>{t('common:common.close')}</Button>
            <Button variant="primary" loading={busy} disabled={!dirty} onClick={() => void save()}>
              {t('common:common.save')}
            </Button>
          </span>
        </div>
      }
    >
      <div className="stack">
        <div className="row gap wrap between">
          <span className="row gap-sm">
            <Avatar name={user.full_name} />
            <span>
              <strong>{user.email}</strong>
              <span className="muted small" style={{ display: 'block' }}>
                {t('users.createdAt')}: {fmtDateTime(user.created_at)} · {user.auth_provider}
              </span>
            </span>
          </span>
          <CopyValue value={user.id} label={t('users.copyId')} short />
        </div>

        <Field label={t('users.fullName')} htmlFor="e-name">
          <input id="e-name" value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} />
        </Field>
        <Field label={t('users.email')} htmlFor="e-email">
          <input id="e-email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        </Field>
        <div className="grid grid--2">
          <Field label={t('users.studentId')} htmlFor="e-sid">
            <input id="e-sid" value={form.student_id} onChange={(e) => setForm({ ...form, student_id: e.target.value })} />
          </Field>
          <Field label={t('users.locale')} htmlFor="e-loc">
            <select id="e-loc" value={form.locale} onChange={(e) => setForm({ ...form, locale: e.target.value })}>
              {LOCALES.map((l) => (
                <option key={l} value={l}>
                  {t(`users.lang.${l}`)}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <fieldset className="stack stack--tight">
          <legend className="field__label">{t('users.roles')}</legend>
          <p className="muted small" style={{ margin: 0 }}>{t('users.rolesHint')}</p>
          <div className="grid grid--3">
            {ROLES.map((r) => (
              <label key={r} className="check small">
                <input type="checkbox" checked={rolesOf(user).includes(r)} onChange={(e) => void toggleRole(r, e.target.checked)} />
                {t(`common:roles.${r}`)}
              </label>
            ))}
          </div>
        </fieldset>

        <div className="row gap wrap">
          <Button
            icon="shield"
            onClick={async () => {
              try {
                const r = await adminApi.resetPassword(user.id);
                setTemp(r.temporary_password ?? r.password ?? null);
              } catch (e) {
                toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
              }
            }}
          >
            {t('users.resetPassword')}
          </Button>
        </div>
        {temp && (
          <Alert kind="warning" title={t('users.tempPassword', { p: temp })} onClose={() => setTemp(null)}>
            {t('users.tempPasswordHint')}
          </Alert>
        )}

        <ReferencePhotoPanel user={user} onChanged={onChanged} />

        <div>
          <strong>{t('users.audit')}</strong>
          <ul className="timeline">
            {(audit?.items ?? []).slice(0, 15).map((a) => (
              <li key={a.seq}>
                <span className="small">
                  {fmtDateTime(a.created_at)} — {t(`audit.actions.${a.action}`, { defaultValue: a.action })}
                </span>
              </li>
            ))}
            {(audit?.items ?? []).length === 0 && <li className="muted small">{t('common:common.empty')}</li>}
          </ul>
        </div>
      </div>
    </Modal>
  );
}

const REFERENCE_MAX_BYTES = 5 * 1024 * 1024;
const REFERENCE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/**
 * Эталонное фото для face verification (ТЗ §12: «если оно доступно и разрешено»).
 * Загружает сотрудник с правом biometrics:manage — студент заменить фото не может, иначе сверка
 * теряет смысл. Просмотр — отдельное право biometrics:read (ТЗ §22) и только по явному действию:
 * каждое открытие фото сервер пишет в аудит, поэтому оно не подгружается само при открытии карточки.
 */
function ReferencePhotoPanel({ user, onChanged }: { user: AdminUser; onChanged: (u: AdminUser) => void }) {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const has = useAuth((s) => s.has);
  const canRead = has('biometrics:read');
  const canManage = has('biometrics:manage');
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // object URL живёт только пока открыта карточка
  useEffect(() => () => {
    if (preview) URL.revokeObjectURL(preview);
  }, [preview]);

  if (!canRead && !canManage) return null;

  async function show() {
    setBusy(true);
    try {
      const blob = await adminApi.referencePhoto(user.id);
      setPreview(URL.createObjectURL(blob));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  async function upload(file: File) {
    if (!REFERENCE_TYPES.includes(file.type)) {
      toast.error(t('users.reference.badType'));
      return;
    }
    if (file.size > REFERENCE_MAX_BYTES) {
      toast.error(t('users.reference.tooBig'));
      return;
    }
    setBusy(true);
    try {
      const u = await adminApi.setReferencePhoto(user.id, file);
      if (preview) URL.revokeObjectURL(preview);
      setPreview(URL.createObjectURL(file));
      toast.success(t('users.reference.saved'));
      onChanged(u);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    try {
      const u = await adminApi.deleteReferencePhoto(user.id);
      if (preview) URL.revokeObjectURL(preview);
      setPreview(null);
      setConfirmDelete(false);
      toast.success(t('users.reference.deleted'));
      onChanged(u);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="reference-photo stack stack--tight" aria-labelledby="ref-photo-title">
      <div className="row gap between wrap">
        <strong id="ref-photo-title">{t('users.reference.title')}</strong>
        <Badge tone={user.has_reference_photo ? 'success' : 'neutral'} dot>
          {user.has_reference_photo ? t('users.reference.present') : t('users.reference.absent')}
        </Badge>
      </div>
      <p className="muted small" style={{ margin: 0 }}>{t('users.reference.hint')}</p>

      <div className="reference-photo__body">
        <div className="reference-photo__frame">
          {preview ? (
            <img src={preview} alt={t('users.reference.alt', { name: user.full_name })} />
          ) : (
            <Icon name="user" size={36} className="muted" />
          )}
        </div>
        <div className="stack stack--tight">
          {user.has_reference_photo && !preview && canRead && (
            <Button size="sm" icon="eye" loading={busy} onClick={() => void show()}>
              {t('users.reference.show')}
            </Button>
          )}
          {canManage && (
            <label className={`btn btn--sm ${busy ? 'is-disabled' : ''}`}>
              <Icon name="upload" size={15} className="btn__icon" />
              {user.has_reference_photo ? t('users.reference.replace') : t('users.reference.upload')}
              <input
                type="file"
                accept={REFERENCE_TYPES.join(',')}
                className="sr-only"
                disabled={busy}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void upload(f);
                }}
              />
            </label>
          )}
          {canManage && user.has_reference_photo && (
            <Button size="sm" variant="ghost" icon="trash" onClick={() => setConfirmDelete(true)} disabled={busy}>
              {t('users.reference.delete')}
            </Button>
          )}
          <span className="xs muted">{t('users.reference.audited')}</span>
        </div>
      </div>

      <Confirm
        open={confirmDelete}
        title={t('users.reference.deleteTitle')}
        description={t('users.reference.deleteBody', { name: user.full_name })}
        confirmLabel={t('users.reference.delete')}
        busy={busy}
        onConfirm={() => void remove()}
        onClose={() => setConfirmDelete(false)}
      />
    </section>
  );
}

const IMPORT_COLUMNS = ['email', 'full_name', 'student_id', 'group_code', 'role'];

function ImportModal({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function upload() {
    if (!file) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await adminApi.importUsers(file);
      setResult(r);
      onDone();
      toast.success(t('users.importDone', { created: r.created, updated: r.updated ?? 0 }));
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : t('common:errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} title={t('users.import')} onClose={onClose} size="lg">
      <div className="stack">
        <Alert kind="info" title={t('users.importHelpTitle')}>
          <ul style={{ margin: 0, paddingInlineStart: '1.1rem' }}>
            {IMPORT_COLUMNS.map((c) => (
              <li key={c} className="small">
                <code>{c}</code> — {t(`users.importColumns.${c}`)}
              </li>
            ))}
          </ul>
        </Alert>
        <Field label={t('users.importFile')} htmlFor="imp-file" hint={t('users.importFileHint')}>
          <input id="imp-file" type="file" accept=".csv,text/csv" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </Field>
        {err && <Alert kind="error" title={err} />}
        <Button variant="primary" icon="upload" disabled={!file} loading={busy} onClick={() => void upload()}>
          {t('users.importRun')}
        </Button>

        {result && (
          <div className="stack">
            <div className="grid grid--stats">
              <div className="stat stat--success">
                <div className="stat__value">{result.created}</div>
                <div className="stat__label">{t('users.importCreated')}</div>
              </div>
              <div className="stat">
                <div className="stat__value">{result.updated ?? 0}</div>
                <div className="stat__label">{t('users.importUpdated')}</div>
              </div>
              <div className="stat">
                <div className="stat__value">{result.skipped ?? 0}</div>
                <div className="stat__label">{t('users.importSkipped')}</div>
              </div>
              <div className={`stat ${result.errors?.length ? 'stat--danger' : ''}`}>
                <div className="stat__value">{result.errors?.length ?? 0}</div>
                <div className="stat__label">{t('users.importErrors')}</div>
              </div>
            </div>
            {(result.errors ?? []).length > 0 && (
              <div className="table-wrap">
                <table className="table small">
                  <caption className="sr-only">{t('users.importErrors')}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{t('users.importLine')}</th>
                      <th scope="col">{t('users.email')}</th>
                      <th scope="col">{t('users.importError')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.errors.map((e) => (
                      <tr key={`${e.line}-${e.email ?? ''}`}>
                        <td>{e.line}</td>
                        <td>{e.email ?? '—'}</td>
                        <td>
                          <span className="row gap-sm">
                            <Icon name="warning" size={14} />
                            {e.error}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
