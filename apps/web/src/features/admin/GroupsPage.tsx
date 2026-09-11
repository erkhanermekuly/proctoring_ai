/**
 * Группы и подразделения (ТЗ §10): две панели — структура и состав группы,
 * быстрый поиск участника по email/ФИО с подстановкой из GET /users.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { adminApi, type Group } from './api';
import { useApi } from '@/shared/hooks/useApi';
import { useDebounced, useUrlState } from './hooks';
import { Avatar, Confirm, CopyValue } from './ui';
import { Card, PageHeader, EmptyState } from '@/shared/ui/Card';
import { Table } from '@/shared/ui/Table';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Field } from '@/shared/ui/Field';
import { Modal } from '@/shared/ui/Modal';
import { TableSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { ApiError } from '@/shared/api/client';
import { fmtDateTime } from '@/shared/utils/format';

export function GroupsPage() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { get, set } = useUrlState({ group: '', q: '' });
  const [searchInput, setSearchInput] = useState(() => get('q'));
  const search = useDebounced(searchInput);
  const selectedId = get('group');

  const { data: groups, loading, reload } = useApi(() => adminApi.groups({ search: search || undefined }), [search]);
  const { data: depts, reload: reloadDepts } = useApi(() => adminApi.departments(), []);
  const selected = (groups?.items ?? []).find((g) => g.id === selectedId) ?? null;
  const { data: members, reload: reloadMembers } = useApi(
    () => (selectedId ? adminApi.members(selectedId) : Promise.resolve({ items: [], total: 0 })),
    [selectedId],
  );

  const [groupForm, setGroupForm] = useState<{ open: boolean; name: string; code: string; department_id: string }>({ open: false, name: '', code: '', department_id: '' });
  const [deptForm, setDeptForm] = useState<{ open: boolean; name: string; code: string; parent_id: string }>({ open: false, name: '', code: '', parent_id: '' });
  const [removing, setRemoving] = useState<{ user_id: string; full_name: string } | null>(null);

  async function run(fn: () => Promise<unknown>, ok: string, after?: () => Promise<unknown>) {
    try {
      await fn();
      await after?.();
      toast.success(ok);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    }
  }

  return (
    <div className="page">
      <PageHeader
        title={t('groups.title')}
        subtitle={t('groups.subtitle')}
        actions={
          <>
            <Button icon="plus" onClick={() => setDeptForm({ ...deptForm, open: true })}>
              {t('groups.newDept')}
            </Button>
            <Button variant="primary" icon="plus" onClick={() => setGroupForm({ ...groupForm, open: true })}>
              {t('groups.new')}
            </Button>
          </>
        }
      />

      <div className="grid grid--2">
        <Card title={t('groups.groups')} icon="groups" actions={<Badge tone="neutral">{groups?.total ?? 0}</Badge>}>
          <div className="stack">
            <input
              value={searchInput}
              onChange={(e) => {
                setSearchInput(e.target.value);
                set({ q: e.target.value });
              }}
              type="search"
              placeholder={t('groups.searchGroup')}
              aria-label={t('groups.searchGroup')}
            />
            {loading && !groups ? (
              <TableSkeleton rows={5} />
            ) : (groups?.items ?? []).length === 0 ? (
              <EmptyState title={t('groups.emptyGroups')}>{t('groups.emptyGroupsBody')}</EmptyState>
            ) : (
              <Table
                rows={groups?.items ?? []}
                caption={t('groups.groups')}
                onRowClick={(g: Group) => set({ group: g.id })}
                columns={[
                  { key: 'code', title: t('groups.code'), render: (g) => <strong>{g.code}</strong> },
                  { key: 'name', title: t('groups.name') },
                  { key: 'members', title: t('groups.membersCount'), align: 'right', render: (g) => <Badge tone="info">{g.member_count ?? 0}</Badge> },
                  { key: 'source', title: t('groups.source'), render: (g) => <Badge tone={g.source === 'platonus' ? 'info' : 'neutral'}>{t(`groups.sources.${g.source}`, { defaultValue: g.source })}</Badge> },
                ]}
              />
            )}
          </div>
        </Card>

        <Card
          title={selected ? `${t('groups.members')} · ${selected.code}` : t('groups.members')}
          icon="users"
          actions={selected ? <Badge tone="info">{members?.total ?? 0}</Badge> : undefined}
        >
          {!selected ? (
            <EmptyState title={t('groups.pickGroup')}>{t('groups.pickGroupBody')}</EmptyState>
          ) : (
            <div className="stack">
              <MemberAdder groupId={selected.id} onAdded={() => void Promise.all([reloadMembers(), reload()])} />
              <Table
                rows={(members?.items ?? []).map((m) => ({ ...m, id: m.user_id }))}
                caption={t('groups.members')}
                columns={[
                  {
                    key: 'full_name',
                    title: t('users.fullName'),
                    render: (m) => (
                      <span className="row gap-sm">
                        <Avatar name={m.full_name} size={28} />
                        <span>
                          {m.full_name}
                          <span className="muted small" style={{ display: 'block' }}>{m.email}</span>
                        </span>
                      </span>
                    ),
                  },
                  { key: 'student_id', title: t('users.studentId'), render: (m) => m.student_id ?? '—' },
                  { key: 'joined_at', title: t('groups.joinedAt'), render: (m) => <span className="small nowrap">{fmtDateTime(m.joined_at)}</span> },
                  {
                    key: 'x',
                    title: t('common:common.actions'),
                    align: 'right',
                    render: (m) => (
                      <Button size="sm" variant="ghost" icon="trash" aria-label={t('groups.removeMember', { name: m.full_name })} onClick={() => setRemoving({ user_id: m.user_id, full_name: m.full_name })} />
                    ),
                  },
                ]}
              />
            </div>
          )}
        </Card>

        <Card title={t('groups.departments')} icon="committee" actions={<Badge tone="neutral">{depts?.total ?? 0}</Badge>}>
          <Table
            rows={depts?.items ?? []}
            caption={t('groups.departments')}
            columns={[
              { key: 'code', title: t('groups.code'), render: (d) => d.code ?? '—' },
              { key: 'name', title: t('groups.name') },
              { key: 'id', title: 'ID', align: 'right', render: (d) => <CopyValue value={d.id} label={t('groups.copyId')} short /> },
            ]}
          />
        </Card>
      </div>

      <Modal open={groupForm.open} title={t('groups.new')} onClose={() => setGroupForm({ ...groupForm, open: false })} size="sm">
        <div className="stack">
          <Field label={t('groups.code')} htmlFor="g-code" required hint={t('groups.codeHint')}>
            <input id="g-code" value={groupForm.code} onChange={(e) => setGroupForm({ ...groupForm, code: e.target.value })} />
          </Field>
          <Field label={t('groups.name')} htmlFor="g-name" required>
            <input id="g-name" value={groupForm.name} onChange={(e) => setGroupForm({ ...groupForm, name: e.target.value })} />
          </Field>
          <Field label={t('groups.department')} htmlFor="g-dept">
            <select id="g-dept" value={groupForm.department_id} onChange={(e) => setGroupForm({ ...groupForm, department_id: e.target.value })}>
              <option value="">{t('common:common.none')}</option>
              {(depts?.items ?? []).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </Field>
          <Button
            variant="primary"
            disabled={!groupForm.code || !groupForm.name}
            onClick={() =>
              void run(
                () => adminApi.createGroup({ code: groupForm.code, name: groupForm.name, department_id: groupForm.department_id || null }),
                t('groups.groupCreated'),
                async () => {
                  setGroupForm({ open: false, name: '', code: '', department_id: '' });
                  await reload();
                },
              )
            }
          >
            {t('common:common.create')}
          </Button>
        </div>
      </Modal>

      <Modal open={deptForm.open} title={t('groups.newDept')} onClose={() => setDeptForm({ ...deptForm, open: false })} size="sm">
        <div className="stack">
          <Field label={t('groups.code')} htmlFor="d-code">
            <input id="d-code" value={deptForm.code} onChange={(e) => setDeptForm({ ...deptForm, code: e.target.value })} />
          </Field>
          <Field label={t('groups.name')} htmlFor="d-name" required>
            <input id="d-name" value={deptForm.name} onChange={(e) => setDeptForm({ ...deptForm, name: e.target.value })} />
          </Field>
          <Field label={t('groups.parent')} htmlFor="d-parent">
            <select id="d-parent" value={deptForm.parent_id} onChange={(e) => setDeptForm({ ...deptForm, parent_id: e.target.value })}>
              <option value="">{t('common:common.none')}</option>
              {(depts?.items ?? []).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </Field>
          <Button
            variant="primary"
            disabled={!deptForm.name}
            onClick={() =>
              void run(
                () => adminApi.createDepartment({ name: deptForm.name, code: deptForm.code || null, parent_id: deptForm.parent_id || null }),
                t('groups.deptCreated'),
                async () => {
                  setDeptForm({ open: false, name: '', code: '', parent_id: '' });
                  await reloadDepts();
                },
              )
            }
          >
            {t('common:common.create')}
          </Button>
        </div>
      </Modal>

      <Confirm
        open={Boolean(removing)}
        title={t('groups.removeTitle')}
        description={t('groups.removeBody', { name: removing?.full_name ?? '', group: selected?.name ?? '' })}
        confirmLabel={t('common:common.delete')}
        onClose={() => setRemoving(null)}
        onConfirm={() => {
          const target = removing;
          setRemoving(null);
          if (target && selected) void run(() => adminApi.removeMember(selected.id, target.user_id), t('groups.removed'), () => Promise.all([reloadMembers(), reload()]));
        }}
      />
    </div>
  );
}

/** Быстрое добавление участника: поиск по email/ФИО среди пользователей организации. */
function MemberAdder({ groupId, onAdded }: { groupId: string; onAdded: () => void }) {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const [query, setQuery] = useState('');
  const debounced = useDebounced(query);
  const { data } = useApi(() => (debounced.length >= 2 ? adminApi.users({ search: debounced, page_size: 8 }) : Promise.resolve({ items: [], total: 0 })), [debounced]);

  async function add(userId: string, name: string) {
    try {
      await adminApi.addMembers(groupId, [userId]);
      setQuery('');
      onAdded();
      toast.success(t('groups.added', { name }));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    }
  }

  return (
    <div className="stack stack--tight">
      <Field label={t('groups.addMember')} htmlFor="member-q" hint={t('groups.addMemberHint')}>
        <input id="member-q" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('groups.addMemberPlaceholder')} />
      </Field>
      {debounced.length >= 2 && (
        <ul className="stack stack--tight" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {(data?.items ?? []).map((u) => (
            <li key={u.id} className="row between gap-sm">
              <span className="row gap-sm">
                <Avatar name={u.full_name} size={26} />
                <span className="small">
                  {u.full_name} <span className="muted">{u.email}</span>
                </span>
              </span>
              <Button size="sm" icon="plus" onClick={() => void add(u.id, u.full_name)}>
                {t('common:common.add')}
              </Button>
            </li>
          ))}
          {(data?.items ?? []).length === 0 && <li className="muted small">{t('groups.noCandidates')}</li>}
        </ul>
      )}
    </div>
  );
}
