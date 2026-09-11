/** Панель проктора (ТЗ §9): назначенные экзамены, итоги смены, переход к наблюдению. */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import './proctor.css';
import { proctorApi, type ProctorExam } from './api';
import { useApi } from '@/shared/hooks/useApi';
import { Card, EmptyState, Hero, Stat } from '@/shared/ui/Card';
import { Badge } from '@/shared/ui/Badge';
import { Alert } from '@/shared/ui/Alert';
import { CardsSkeleton, Skeleton } from '@/shared/ui/Skeleton';
import { Icon } from '@/shared/ui/Icon';
import { fmtDateTime } from '@/shared/utils/format';

/** Экзамен идёт прямо сейчас: есть активные сессии либо текущее время внутри окна. */
function isLive(e: ProctorExam): boolean {
  if (e.sessions_active > 0) return true;
  const now = Date.now();
  const from = e.window_start ? Date.parse(e.window_start) : NaN;
  const to = e.window_end ? Date.parse(e.window_end) : NaN;
  return Number.isFinite(from) && Number.isFinite(to) && now >= from && now <= to;
}

export function ProctorDashboardPage() {
  const { t } = useTranslation(['proctor', 'common']);
  const { data, loading, error } = useApi(() => proctorApi.exams(), [], { intervalMs: 15000 });

  const totals = useMemo(() => {
    const list = data ?? [];
    return {
      exams: list.length,
      live: list.filter(isLive).length,
      active: list.reduce((s, e) => s + e.sessions_active, 0),
      offline: list.reduce((s, e) => s + e.sessions_offline, 0),
      highRisk: list.reduce((s, e) => s + e.high_risk, 0),
      incidents: list.reduce((s, e) => s + e.open_incidents, 0),
    };
  }, [data]);

  const sorted = useMemo(
    () => [...(data ?? [])].sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.high_risk - a.high_risk || b.sessions_active - a.sessions_active),
    [data],
  );

  return (
    <div className="page">
      <Hero
        title={t('dash.title')}
        lead={t('dash.subtitle')}
        actions={
          <Link className="btn btn--primary" to="/proctor/incidents">
            <Icon name="incident" size={17} className="btn__icon" />
            {t('dash.queue')}
          </Link>
        }
      >
        <div className="grid grid--stats" style={{ marginTop: 'var(--s-4)' }}>
          {loading && !data ? (
            <Skeleton variant="title" count={4} />
          ) : (
            <>
              <Stat icon="proctor" label={t('dash.active')} value={totals.active} hint={t('dash.liveExams', { n: totals.live })} />
              <Stat icon="network" label={t('dash.offline')} value={totals.offline} tone={totals.offline ? 'warning' : 'default'} hint={t('dash.offlineHint')} />
              <Stat icon="ai" label={t('dash.highRisk')} value={totals.highRisk} tone={totals.highRisk ? 'danger' : 'default'} hint={t('dash.highRiskHint')} />
              <Stat icon="incident" label={t('dash.openIncidents')} value={totals.incidents} tone={totals.incidents ? 'warning' : 'default'} hint={t('dash.reviewHint')} />
            </>
          )}
        </div>
      </Hero>

      {error && <Alert kind="error" title={error.message} />}
      {loading && !data && <CardsSkeleton count={4} />}
      {data && data.length === 0 && <EmptyState title={t('dash.empty')}>{t('dash.emptyHint')}</EmptyState>}

      <div className="grid grid--2">
        {sorted.map((e) => {
          const live = isLive(e);
          return (
            <Card
              key={e.id}
              title={e.title}
              ornament={live}
              tone={e.high_risk > 0 ? 'danger' : e.open_incidents > 0 ? 'warning' : undefined}
              actions={
                <>
                  {live && (
                    <Badge tone="success" dot pulse>
                      {t('dash.liveNow')}
                    </Badge>
                  )}
                  <Badge tone="info">{t(`common:mode.${e.proctoring_mode}`)}</Badge>
                </>
              }
              footer={
                <div className="row gap wrap between">
                  <span className="muted small">{e.live_video_allowed ? t('live.liveVideo') : t('live.liveVideoOff')}</span>
                  <Link className="btn btn--primary btn--sm" to={`/proctor/live/${e.id}`} aria-label={`${t('dash.open')}: ${e.title}`}>
                    <Icon name="proctor" size={15} className="btn__icon" />
                    {t('dash.open')}
                  </Link>
                </div>
              }
            >
              <p className="muted small" style={{ marginTop: 0 }}>
                {fmtDateTime(e.window_start)} — {fmtDateTime(e.window_end)} · {e.duration_minutes} {t('common:common.minutes')}
              </p>
              <div className="grid grid--stats">
                <Stat label={t('dash.active')} value={e.sessions_active} hint={t('dash.ofTotal', { n: e.sessions_total })} />
                <Stat label={t('dash.offline')} value={e.sessions_offline} tone={e.sessions_offline ? 'warning' : 'default'} />
                <Stat label={t('dash.highRisk')} value={e.high_risk} tone={e.high_risk ? 'danger' : 'default'} />
                <Stat label={t('dash.openIncidents')} value={e.open_incidents} tone={e.open_incidents ? 'warning' : 'default'} />
                <Stat label={t('dash.completed')} value={e.sessions_completed} />
              </div>
              <div className="row gap wrap small" style={{ marginTop: 'var(--s-3)' }}>
                <span className={`sensor ${e.screen_monitoring ? 'sensor--ok' : ''}`}>{e.screen_monitoring ? t('live.screen') : t('dash.screenOff')}</span>
                {e.open_incidents > 0 && (
                  <Link className="link" to={`/proctor/incidents?exam=${e.id}`}>
                    {t('dash.toQueue')}
                  </Link>
                )}
              </div>
            </Card>
          );
        })}
      </div>
      {data && data.length > 0 && <p className="muted small">{t('common:risk.disclaimer')}</p>}
    </div>
  );
}
