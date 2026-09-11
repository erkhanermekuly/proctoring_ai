/**
 * Интеграции (ТЗ §19, §22): карточки провайдеров, подключение с раздельными вкладками
 * «Настройки» и «Секреты» (только ссылки env:/file:, значения не отображаются),
 * журнал задач синхронизации с автообновлением.
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { adminApi, type Connection } from './api';
import { JsonEditor } from './JsonEditor';
import { useApi } from '@/shared/hooks/useApi';
import { useAutoRefresh, useUrlState } from './hooks';
import { Confirm, CopyValue } from './ui';
import { Card, PageHeader, EmptyState } from '@/shared/ui/Card';
import { Table } from '@/shared/ui/Table';
import { Tabs } from '@/shared/ui/Tabs';
import { Button } from '@/shared/ui/Button';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { Field } from '@/shared/ui/Field';
import { Modal } from '@/shared/ui/Modal';
import { Alert } from '@/shared/ui/Alert';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';
import { ApiError, API_BASE } from '@/shared/api/client';

const PROVIDERS: { code: string; icon: IconName }[] = [
  { code: 'platonus', icon: 'integration' },
  { code: 'moodle_lti', icon: 'course' },
  { code: 'lms_rest', icon: 'network' },
  { code: 'ldap', icon: 'users' },
  { code: 'oidc', icon: 'shield' },
  { code: 'saml', icon: 'shield' },
  { code: 'smtp', icon: 'send' },
  { code: 'sms', icon: 'bell' },
];
const SCOPES = ['students', 'groups', 'disciplines', 'exams', 'results', 'all'];
const SECRET_RE = /^(env|file):.+$/;
const JOBS_REFRESH_MS = 15000;

type Draft = Partial<Connection> & { provider: string; name: string; config: Record<string, unknown>; secret_ref: string; is_enabled: boolean };

const emptyDraft = (provider: string): Draft => ({ provider, name: '', config: {}, secret_ref: '', is_enabled: true });

export function IntegrationsPage() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { get, set } = useUrlState({ jobTab: 'all' });
  const { data, loading, reload } = useApi(() => adminApi.connections(), []);
  const { data: jobs, reload: reloadJobs } = useApi(() => adminApi.syncJobs(), []);
  const paused = useAutoRefresh(reloadJobs, JOBS_REFRESH_MS);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [tab, setTab] = useState<'settings' | 'secrets'>('settings');
  const [deleting, setDeleting] = useState<Connection | null>(null);
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState('students');

  const connections = useMemo(() => data?.items ?? [], [data]);
  const byProvider = useMemo(() => {
    const map = new Map<string, Connection[]>();
    for (const c of connections) map.set(c.provider, [...(map.get(c.provider) ?? []), c]);
    return map;
  }, [connections]);

  const platonus = connections.find((c) => c.provider === 'platonus' && c.is_enabled);
  const ldap = connections.find((c) => c.provider === 'ldap' && c.is_enabled);
  const jobFilter = get('jobTab');
  const visibleJobs = (jobs?.items ?? []).filter((j) => jobFilter === 'all' || j.status === jobFilter);

  const secretInvalid = Boolean(draft?.secret_ref) && !SECRET_RE.test(draft?.secret_ref ?? '');

  async function run(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    try {
      await fn();
      await Promise.all([reload(), reloadJobs()]);
      toast.success(ok);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!draft || secretInvalid) return;
    const body = { name: draft.name, config: draft.config, secret_ref: draft.secret_ref || null, is_enabled: draft.is_enabled, ...(draft.id ? {} : { provider: draft.provider }) };
    await run(() => (draft.id ? adminApi.updateConnection(draft.id, body) : adminApi.createConnection(body)), t('integrations.saved'));
    setDraft(null);
  }

  async function test(c: Connection) {
    try {
      const r = await adminApi.testConnection(c.id);
      await reload();
      if (r.ok) toast.success(t('integrations.testOk', { name: c.name }), r.message ?? undefined);
      else toast.warning(t('integrations.testFail', { name: c.name }), r.message ?? undefined);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    }
  }

  return (
    <div className="page">
      <PageHeader
        title={t('integrations.title')}
        subtitle={t('integrations.subtitle')}
        actions={
          <Button variant="primary" icon="plus" onClick={() => { setDraft(emptyDraft('platonus')); setTab('settings'); }}>
            {t('integrations.new')}
          </Button>
        }
      />

      {loading && !data ? (
        <CardsSkeleton count={4} />
      ) : (
        <div className="grid grid--3">
          {PROVIDERS.map((p) => {
            const items = byProvider.get(p.code) ?? [];
            const primary = items[0];
            const tone = primary ? (primary.status === 'ok' ? 'success' : primary.status === 'error' ? 'danger' : 'neutral') : 'neutral';
            return (
              <Card
                key={p.code}
                title={t(`integrations.providers.${p.code}`)}
                icon={p.icon}
                interactive
                actions={<Badge tone={tone} dot>{primary ? t(`integrations.statuses.${primary.status}`, { defaultValue: primary.status }) : t('integrations.notConnected')}</Badge>}
              >
                <div className="stack stack--tight">
                  <p className="muted small" style={{ margin: 0 }}>{t(`integrations.providerHints.${p.code}`)}</p>
                  {items.map((c) => (
                    <div key={c.id} className="row between gap-sm wrap">
                      <span className="small">
                        <strong>{c.name}</strong>
                        {!c.is_enabled && <Badge tone="neutral">{t('common:common.disabled')}</Badge>}
                        <span className="muted" style={{ display: 'block' }}>
                          {t('integrations.lastSync')}: {fmtDateTime(c.last_sync_at)}
                        </span>
                      </span>
                      <span className="row gap-sm">
                        <Button size="sm" icon="refresh" aria-label={t('integrations.test')} onClick={() => void test(c)} />
                        <Button size="sm" icon="edit" aria-label={t('integrations.edit', { name: c.name })} onClick={() => { setDraft({ ...c, secret_ref: c.secret_ref ?? '', config: c.config ?? {} }); setTab('settings'); }} />
                      </span>
                    </div>
                  ))}
                  {items.length === 0 && (
                    <Button size="sm" icon="plus" onClick={() => { setDraft(emptyDraft(p.code)); setTab('settings'); }}>
                      {t('integrations.connect')}
                    </Button>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <div style={{ marginTop: 'var(--s-4)' }}>
        <Card title={t('integrations.sync')} icon="refresh">
          <div className="row gap wrap">
            <Field label={t('integrations.scope')} htmlFor="sync-scope">
              <select id="sync-scope" value={scope} onChange={(e) => setScope(e.target.value)}>
                {SCOPES.map((s) => (
                  <option key={s} value={s}>
                    {t(`integrations.scopes.${s}`)}
                  </option>
                ))}
              </select>
            </Field>
            <Button icon="send" disabled={busy} onClick={() => void run(() => adminApi.platonusSync(scope, platonus?.id), t('integrations.syncStarted'))}>
              {t('integrations.platonusSync')}
            </Button>
            <Button icon="send" disabled={busy} onClick={() => void run(() => adminApi.ldapSync(ldap?.id), t('integrations.syncStarted'))}>
              {t('integrations.ldapSync')}
            </Button>
          </div>
          <div className="stack stack--tight" style={{ marginTop: 'var(--s-3)' }}>
            <span className="field__label">{t('integrations.endpoints')}</span>
            <CopyValue value={`${API_BASE}/integrations/sso/oidc/start`} label={t('integrations.oidcStart')} />
            <CopyValue value={`${API_BASE}/integrations/sso/saml/metadata`} label={t('integrations.samlMetadata')} />
            <CopyValue value={`${API_BASE}/integrations/lti/jwks`} label={t('integrations.ltiJwks')} />
          </div>
        </Card>
      </div>

      <div style={{ marginTop: 'var(--s-4)' }}>
        <Card
          title={t('integrations.jobs')}
          icon="audit"
          actions={
            <span className="row gap-sm">
              {paused && <span className="muted small">{t('dash.refreshPaused')}</span>}
              <Button size="sm" icon="refresh" aria-label={t('common:common.refresh')} onClick={() => void reloadJobs()} />
            </span>
          }
        >
          <Tabs
            value={jobFilter}
            onChange={(v) => set({ jobTab: v })}
            tabs={[
              { key: 'all', label: t('common:common.all'), count: jobs?.items.length ?? 0 },
              { key: 'running', label: t('integrations.jobStatus.running') },
              { key: 'done', label: t('integrations.jobStatus.done') },
              { key: 'failed', label: t('integrations.jobStatus.failed') },
            ]}
          />
          {visibleJobs.length === 0 ? (
            <EmptyState title={t('integrations.noJobs')}>{t('integrations.noJobsBody')}</EmptyState>
          ) : (
            <Table
              rows={visibleJobs}
              caption={t('integrations.jobs')}
              columns={[
                { key: 'job_type', title: t('integrations.job'), render: (j) => t(`integrations.jobTypes.${j.job_type}`, { defaultValue: j.job_type }) },
                { key: 'status', title: t('common:common.status'), render: (j) => <Badge tone={statusTone(j.status)} dot pulse={j.status === 'running'}>{t(`integrations.jobStatus.${j.status}`, { defaultValue: j.status })}</Badge> },
                { key: 'started_at', title: t('integrations.started'), render: (j) => <span className="small nowrap">{fmtDateTime(j.started_at ?? j.created_at)}</span> },
                { key: 'finished_at', title: t('integrations.finished'), render: (j) => <span className="small nowrap">{fmtDateTime(j.finished_at)}</span> },
                {
                  key: 'stats',
                  title: t('integrations.stats'),
                  render: (j) =>
                    j.error ? (
                      <span className="row gap-sm">
                        <Icon name="error" size={14} />
                        <span className="small">{j.error}</span>
                      </span>
                    ) : (
                      <span className="row gap-sm wrap">
                        {Object.entries(j.stats ?? {}).map(([k, v]) => (
                          <span key={k} className="chip">
                            {t(`integrations.statKeys.${k}`, { defaultValue: k })} <strong>{String(v)}</strong>
                          </span>
                        ))}
                      </span>
                    ),
                },
              ]}
            />
          )}
        </Card>
      </div>

      <Modal
        open={Boolean(draft)}
        title={draft?.id ? draft.name : t('integrations.new')}
        onClose={() => setDraft(null)}
        size="lg"
        footer={
          <div className="row gap between">
            {draft?.id ? (
              <Button variant="danger" icon="trash" onClick={() => setDeleting(draft as Connection)}>
                {t('common:common.delete')}
              </Button>
            ) : (
              <span />
            )}
            <span className="row gap">
              <Button onClick={() => setDraft(null)}>{t('common:common.cancel')}</Button>
              <Button variant="primary" loading={busy} disabled={!draft?.name || secretInvalid} onClick={() => void save()}>
                {t('common:common.save')}
              </Button>
            </span>
          </div>
        }
      >
        {draft && (
          <div className="stack">
            <Tabs value={tab} onChange={(v) => setTab(v as 'settings' | 'secrets')} tabs={[{ key: 'settings', label: t('integrations.tabSettings') }, { key: 'secrets', label: t('integrations.tabSecrets') }]} />
            {tab === 'settings' ? (
              <div className="stack">
                <Field label={t('integrations.provider')} htmlFor="c-prov">
                  <select id="c-prov" value={draft.provider} disabled={Boolean(draft.id)} onChange={(e) => setDraft({ ...draft, provider: e.target.value })}>
                    {PROVIDERS.map((p) => (
                      <option key={p.code} value={p.code}>
                        {t(`integrations.providers.${p.code}`)}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t('integrations.name')} htmlFor="c-name" required>
                  <input id="c-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                </Field>
                <JsonEditor id="c-config" label={t('integrations.config')} rows={8} value={draft.config} onChange={(v) => setDraft({ ...draft, config: v as Record<string, unknown> })} />
                <p className="muted small" style={{ margin: 0 }}>{t('integrations.configHint')}</p>
                <label className="check">
                  <input type="checkbox" checked={draft.is_enabled} onChange={(e) => setDraft({ ...draft, is_enabled: e.target.checked })} />
                  {t('integrations.enabled')}
                </label>
              </div>
            ) : (
              <div className="stack">
                <Alert kind="info" title={t('integrations.secretsTitle')}>{t('integrations.secretsHint')}</Alert>
                <Field
                  label={t('integrations.secretRef')}
                  htmlFor="c-secret"
                  hint={t('integrations.secretRefHint')}
                  error={secretInvalid ? t('integrations.secretRefInvalid') : null}
                >
                  <input id="c-secret" value={draft.secret_ref} placeholder="env:PLATONUS_TOKEN" onChange={(e) => setDraft({ ...draft, secret_ref: e.target.value })} />
                </Field>
                <p className="small">
                  {t('integrations.secretPresent')}: <Badge tone={draft.has_secret || draft.secret_ref ? 'success' : 'neutral'}>{draft.has_secret || draft.secret_ref ? t('common:common.yes') : t('common:common.no')}</Badge>
                </p>
              </div>
            )}
          </div>
        )}
      </Modal>

      <Confirm
        open={Boolean(deleting)}
        title={t('integrations.confirmDeleteTitle')}
        description={t('integrations.confirmDeleteBody', { name: deleting?.name ?? '' })}
        confirmLabel={t('common:common.delete')}
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          const target = deleting;
          setDeleting(null);
          setDraft(null);
          if (target) void run(() => adminApi.deleteConnection(target.id), t('integrations.deleted'));
        }}
      />
    </div>
  );
}
