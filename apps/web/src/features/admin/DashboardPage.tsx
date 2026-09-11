/**
 * Мониторинг платформы (ТЗ §10, §25): состояние компонентов, KPI, очереди Celery,
 * использование bucket'ов MinIO. Автообновление приостанавливается на неактивной вкладке.
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { adminApi, OBSERVABILITY_DEFAULTS, type ComponentStatus } from './api';
import { useAutoRefresh } from './hooks';
import { useApi } from '@/shared/hooks/useApi';
import { Card, Hero, Stat } from '@/shared/ui/Card';
import { Badge, type BadgeTone } from '@/shared/ui/Badge';
import { Button } from '@/shared/ui/Button';
import { Alert } from '@/shared/ui/Alert';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { BarChart } from '@/shared/ui/BarChart';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { fmtDateTime } from '@/shared/utils/format';

const REFRESH_MS = 15000;
const STORAGE_REFRESH_MS = 60000;

const STATE: Record<string, { sensor: string; tone: BadgeTone }> = {
  ok: { sensor: 'sensor--ok', tone: 'success' },
  degraded: { sensor: 'sensor--degraded', tone: 'warning' },
  skipped: { sensor: 'sensor--degraded', tone: 'neutral' },
  not_configured: { sensor: 'sensor--degraded', tone: 'neutral' },
  down: { sensor: 'sensor--lost', tone: 'danger' },
  error: { sensor: 'sensor--lost', tone: 'danger' },
};
const stateOf = (s: string) => STATE[s] ?? { sensor: 'sensor--off', tone: 'neutral' as BadgeTone };

const COMPONENT_ICON: Record<string, IconName> = { database: 'results', mysql: 'results', redis: 'refresh', storage: 'upload', minio: 'upload', celery: 'send', queues: 'send', broker: 'network', ws: 'network', api: 'monitoring' };
const iconOf = (name: string): IconName => COMPONENT_ICON[name.toLowerCase()] ?? 'monitoring';

const sum = (r: Record<string, number> | undefined) => Object.values(r ?? {}).reduce((a, b) => a + b, 0);
const mb = (bytes: number | null | undefined) => (bytes === null || bytes === undefined ? 0 : bytes / 1024 / 1024);

export function AdminDashboardPage() {
  const { t } = useTranslation(['admin', 'common']);
  const { data: status, error, loading, reload } = useApi(() => adminApi.status(), []);
  const { data: queues, reload: reloadQueues } = useApi(() => adminApi.queues(), []);
  const { data: storage, reload: reloadStorage } = useApi(() => adminApi.storage(), []);
  const { data: summary } = useApi(() => adminApi.summary(), []);

  const paused = useAutoRefresh(() => Promise.all([reload(), reloadQueues()]), REFRESH_MS);
  useAutoRefresh(reloadStorage, STORAGE_REFRESH_MS);

  const components: ComponentStatus[] = useMemo(() => status?.components ?? [], [status]);
  const problems = components.filter((c) => c.status !== 'ok' && c.status !== 'skipped' && c.status !== 'not_configured');
  const healthy = problems.length === 0 && (status?.status === 'ok' || !status);

  const queueData = (queues?.queues ?? []).map((q) => ({ label: q.queue, value: q.depth ?? 0, title: `${q.queue}: ${q.depth ?? 0}` }));
  const bucketData = (storage?.buckets ?? []).map((b) => ({ label: b.name, value: Number(mb(b.used_bytes).toFixed(1)), title: `${b.name} (${b.bucket})` }));

  return (
    <div className="page">
      <Hero
        title={healthy ? t('dash.allOk') : t('dash.issues', { n: problems.length })}
        lead={status ? t('dash.lead', { version: status.version, env: status.environment, time: fmtDateTime(status.server_time) }) : t('dash.subtitle')}
        actions={
          <>
            <Button icon="refresh" onClick={() => void reload()}>
              {t('common:common.refresh')}
            </Button>
            <a className="btn" href={OBSERVABILITY_DEFAULTS.grafana} target="_blank" rel="noreferrer">
              <Icon name="external" size={16} className="btn__icon" /> {t('dash.grafana')}
            </a>
            <a className="btn" href={OBSERVABILITY_DEFAULTS.prometheus} target="_blank" rel="noreferrer">
              <Icon name="external" size={16} className="btn__icon" /> {t('dash.prometheus')}
            </a>
          </>
        }
      >
        <div className="grid grid--stats" style={{ marginTop: 'var(--s-5)' }}>
          <Stat icon="proctor" label={t('dash.activeSessions')} value={status?.active_sessions ?? '—'} hint={t('dash.activeSessionsHint')} />
          <Stat icon="network" label={t('dash.wsConnections')} value={status?.ws_connections ?? '—'} hint={t('dash.wsHint')} />
          <Stat icon="users" label={t('dash.users')} value={summary ? sum(summary.users) : '—'} hint={summary ? t('dash.usersActive', { n: summary.users.active ?? 0 }) : undefined} />
          <Stat icon="exam" label={t('dash.exams')} value={summary ? sum(summary.exams) : '—'} hint={summary ? t('dash.sessionsTotal', { n: sum(summary.sessions) }) : undefined} />
        </div>
        {paused && <p className="muted small" style={{ marginBottom: 0 }}>{t('dash.refreshPaused')}</p>}
      </Hero>

      {error && <Alert kind="error" title={error.message} />}
      {loading && !status && <CardsSkeleton count={4} />}

      <Card title={t('dash.components')} icon="monitoring" actions={<Badge tone={healthy ? 'success' : 'warning'} dot pulse={!healthy}>{healthy ? t('dash.stateOk') : t('dash.stateDegraded')}</Badge>}>
        <div className="grid grid--3">
          {components.map((c) => {
            const s = stateOf(c.status);
            return (
              <div key={c.name} className="card card--flat" style={{ padding: 'var(--s-4)' }}>
                <div className="row between gap-sm">
                  <span className="row gap-sm">
                    <Icon name={iconOf(c.name)} size={16} />
                    <strong>{t(`dash.component.${c.name}`, { defaultValue: c.name })}</strong>
                  </span>
                  <span className={`sensor ${s.sensor}`}>{t(`dash.status.${c.status}`, { defaultValue: c.status })}</span>
                </div>
                <div className="row between gap-sm small muted" style={{ marginTop: 'var(--s-2)' }}>
                  <span>{c.detail ?? '—'}</span>
                  <span className="mono nowrap">{c.latency_ms !== null && c.latency_ms !== undefined ? `${c.latency_ms.toFixed(1)} ${t('dash.ms')}` : '—'}</span>
                </div>
              </div>
            );
          })}
          {components.length === 0 && !loading && <p className="muted small">{t('common:common.notAvailable')}</p>}
        </div>
      </Card>

      <div className="grid grid--2" style={{ marginTop: 'var(--s-4)' }}>
        <Card title={t('dash.queues')} icon="send" actions={<Badge tone="neutral">{queues?.broker ?? '—'}</Badge>}>
          <BarChart data={queueData} ariaLabel={t('dash.queuesChart')} height={170} />
          {Object.keys(queues?.backlog ?? {}).length > 0 && (
            <div className="row gap-sm wrap" style={{ marginTop: 'var(--s-3)' }}>
              {Object.entries(queues?.backlog ?? {}).map(([k, v]) => (
                <span key={k} className="chip">
                  {t(`dash.backlog.${k}`, { defaultValue: k })} <strong>{v}</strong>
                </span>
              ))}
            </div>
          )}
        </Card>

        <Card title={t('dash.storage')} icon="upload" actions={<Badge tone="neutral">{storage?.storage ?? '—'}</Badge>}>
          <BarChart data={bucketData} ariaLabel={t('dash.storageChart')} height={170} valueFormat={(v) => `${v} ${t('dash.mb')}`} />
          <div className="row gap-sm wrap" style={{ marginTop: 'var(--s-3)' }}>
            {(storage?.buckets ?? []).map((b) => (
              <span key={b.bucket} className={`sensor ${stateOf(b.status).sensor}`}>
                {b.name}
              </span>
            ))}
          </div>
        </Card>
      </div>

      {status?.sessions_by_status && Object.keys(status.sessions_by_status).length > 0 && (
        <div style={{ marginTop: 'var(--s-4)' }}><Card title={t('dash.sessionsByStatus')} icon="proctor">
          <div className="row gap-sm wrap">
            {Object.entries(status.sessions_by_status).map(([k, v]) => (
              <span key={k} className="chip">
                {t(`common:status.${k}`, { defaultValue: k })} <strong>{v}</strong>
              </span>
            ))}
          </div>
        </Card></div>
      )}
    </div>
  );
}
