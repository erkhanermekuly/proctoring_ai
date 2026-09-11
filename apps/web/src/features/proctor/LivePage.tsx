/**
 * Live-панель наблюдения (ТЗ §9, §18: GET /proctor/live + WS /proctor).
 * Очередь участников по risk score, фильтры в URL, два представления (таблица/плитки),
 * состояние канала обновлений и счётчик новых инцидентов. Решение всегда принимает человек (ТЗ §27).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { WsEnvelope } from '@proctoring/contracts';
import './proctor.css';
import { proctorApi, type Participant } from './api';
import { ChipToggle, ConnBadge, Initials, needsAttention, openIncidents, type ConnState } from './components';
import { useApi } from '@/shared/hooks/useApi';
import { WsClient } from '@/shared/api/ws';
import { PageHeader, EmptyState } from '@/shared/ui/Card';
import { Badge, statusTone, severityTone } from '@/shared/ui/Badge';
import { Button, Segmented } from '@/shared/ui/Button';
import { RiskMeter } from '@/shared/ui/RiskMeter';
import { Alert } from '@/shared/ui/Alert';
import { TableSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { Icon } from '@/shared/ui/Icon';
import { fmtTime, fmtDateTime } from '@/shared/utils/format';
import { LiveViewModal } from './LiveViewModal';

// камера студента есть с шага идентификации и до конца экзамена
const LIVE_STATUSES = new Set(['IDENTITY_CHECK', 'READY', 'IN_PROGRESS', 'TEMP_OFFLINE']);
const canWatch = (p: Participant): boolean => p.live_video_allowed && LIVE_STATUSES.has(p.status) && !p.offline;

const LEVELS = ['low', 'medium', 'high'] as const;
const STATUSES = ['IN_PROGRESS', 'TEMP_OFFLINE', 'READY', 'IDENTITY_CHECK', 'SYSTEM_CHECK', 'COMPLETED', 'TERMINATED'] as const;
const EVENT_TYPES = ['FACE_MISSING', 'MULTIPLE_FACES', 'GAZE_AWAY', 'PHONE_DETECTED', 'BOOK_PAPER_DETECTED', 'SECOND_DEVICE_DETECTED', 'MULTIPLE_SPEAKERS', 'TAB_HIDDEN', 'FULLSCREEN_EXIT', 'COPY_PASTE', 'NETWORK_LOST'] as const;
const REFRESH_OPTIONS = ['5', '10', '30'] as const;
const SENSOR_KEYS = ['camera', 'mic', 'screen_share', 'network'] as const;
const TOAST_THROTTLE_MS = 10_000;

const riskOf = (p: Participant) => Math.max(p.risk.score, p.risk.academic_score);

export function LivePage() {
  const { t } = useTranslation(['proctor', 'common']);
  const { examId = '' } = useParams();
  const toast = useToast();
  const [params, setParams] = useSearchParams();

  const view = params.get('view') === 'tiles' ? 'tiles' : 'table';
  const status = params.get('status') ?? '';
  const minLevel = params.get('level') ?? '';
  const eventType = params.get('event') ?? '';
  const includeCompleted = params.get('completed') === '1';
  const onlyOffline = params.get('offline') === '1';
  const onlyAttention = params.get('attention') === '1';
  const refreshSec = REFRESH_OPTIONS.includes((params.get('refresh') ?? '') as (typeof REFRESH_OPTIONS)[number]) ? (params.get('refresh') as string) : '10';

  const setParam = useCallback(
    (key: string, value: string | null) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === null || value === '') next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  const [conn, setConn] = useState<ConnState>('connecting');
  const [newIncidents, setNewIncidents] = useState(0);
  const [visible, setVisible] = useState(() => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'));
  const [lastUpdate, setLastUpdate] = useState<string | null>(null);
  const [watching, setWatching] = useState<Participant | null>(null);
  const lastToastRef = useRef(0);

  useEffect(() => {
    const onVis = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const { data: exams } = useApi(() => proctorApi.exams().catch(() => []), []);
  const examTitle = exams?.find((e) => e.id === examId)?.title ?? '';

  const { data, loading, error, reload, setData } = useApi(
    () => proctorApi.live(examId, { status: status || undefined, min_level: minLevel || undefined, event_type: eventType || undefined, include_completed: includeCompleted }),
    [examId, status, minLevel, eventType, includeCompleted],
    { intervalMs: visible ? Number(refreshSec) * 1000 : undefined },
  );

  useEffect(() => {
    if (data?.server_time) setLastUpdate(data.server_time);
  }, [data?.server_time]);

  // WS: обновления risk/incident/status без сырых inference-данных (ТЗ §24)
  useEffect(() => {
    const ws = new WsClient({
      path: `/proctor?exam_id=${examId}`,
      onOpen: () => setConn('online'),
      onClose: () => setConn('connecting'),
    });
    ws.on('*', (m: WsEnvelope) => {
      if (m.type === 'auth.ok') setConn('online');
      if (!m.session_id) return;
      setLastUpdate(m.ts);
      if (m.type === 'incident.created') {
        setNewIncidents((n) => n + 1);
        const now = Date.now();
        if (now - lastToastRef.current > TOAST_THROTTLE_MS) {
          lastToastRef.current = now;
          const d = m.data as { type?: string };
          toast.info(t('live.newIncident'), t(`common:events.${d.type ?? ''}`, { defaultValue: d.type ?? '' }));
        }
      }
      setData((prev) => {
        if (!prev) return prev;
        const participants = prev.participants.map((p) => {
          if (p.session_id !== m.session_id) return p;
          if (m.type === 'risk.updated') {
            const d = m.data as { score: number; level: string; academic_score: number; technical_score: number; top_factors: { signal: string; contribution: number }[] };
            return { ...p, risk: { ...p.risk, score: d.score, level: d.level, academic_score: d.academic_score, technical_score: d.technical_score, top_factors: d.top_factors } };
          }
          if (m.type === 'session.status') {
            const st = (m.data as { status: string }).status;
            return { ...p, status: st, offline: st === 'TEMP_OFFLINE' };
          }
          if (m.type === 'sensor.status') return { ...p, sensor_status: m.data as Record<string, unknown> };
          if (m.type === 'incident.created') {
            const d = m.data as { type: string; severity: string; is_technical: boolean; started_at: string; incident_id: string };
            return {
              ...p,
              incident_counts: { ...p.incident_counts, NEEDS_REVIEW: (p.incident_counts.NEEDS_REVIEW ?? 0) + 1 },
              last_events: [{ id: d.incident_id, event_type: d.type, severity: d.severity, is_technical: d.is_technical, started_at: d.started_at, ended_at: null, incident_id: d.incident_id }, ...p.last_events].slice(0, 5),
            };
          }
          if (m.type === 'session.terminated') return { ...p, status: 'TERMINATED' };
          return p;
        });
        return { ...prev, participants };
      });
      if (m.type === 'incident.created' || m.type === 'session.status') void reload();
    });
    ws.connect();
    return () => {
      ws.close();
      setConn('offline');
    };
  }, [examId, reload, setData, toast, t]);

  const all = useMemo(() => data?.participants ?? [], [data]);
  const counts = useMemo(
    () => ({
      total: all.length,
      offline: all.filter((p) => p.offline).length,
      attention: all.filter(needsAttention).length,
      high: all.filter((p) => p.risk.level === 'high').length,
    }),
    [all],
  );

  const rows = useMemo(() => {
    const list = all.filter((p) => (!onlyOffline || p.offline) && (!onlyAttention || needsAttention(p)));
    return [...list].sort((a, b) => riskOf(b) - riskOf(a) || openIncidents(b) - openIncidents(a));
  }, [all, onlyOffline, onlyAttention]);

  const sensorsOf = (p: Participant) => {
    const s = (p.sensor_status ?? {}) as Record<string, string | boolean>;
    return SENSOR_KEYS.map((k) => {
      const state = String(s[k] ?? (p.offline && k === 'network' ? 'lost' : 'unknown'));
      return (
        <span key={k} className={`sensor sensor--${state}`} title={`${t(`common:sensor.${k}`)}: ${t(`common:sensor.${state}`, { defaultValue: state })}`}>
          {t(`common:sensor.${k}`)}
        </span>
      );
    });
  };

  const lastEvent = (p: Participant) =>
    p.last_events[0] ? (
      <>
        <Badge tone={severityTone(p.last_events[0].severity, p.last_events[0].is_technical)}>{t(`common:events.${p.last_events[0].event_type}`, { defaultValue: p.last_events[0].event_type })}</Badge>
        <div className="muted small">{fmtDateTime(p.last_events[0].started_at)}</div>
      </>
    ) : (
      <span className="muted">—</span>
    );

  const incidentBadges = (p: Participant) => (
    <div className="row gap wrap">
      {Object.entries(p.incident_counts)
        .filter(([, v]) => v > 0)
        .map(([k, v]) => (
          <Badge key={k} tone={statusTone(k)}>
            {t(`common:status.${k}`, { defaultValue: k })}: {v}
          </Badge>
        ))}
    </div>
  );

  return (
    <div className="page">
      <PageHeader
        title={t('live.title', { title: examTitle })}
        subtitle={t('live.sortHint')}
        breadcrumbs={
          <Link className="link" to="/proctor">
            {t('dash.title')}
          </Link>
        }
        actions={
          <>
            <ConnBadge state={conn} label={conn === 'online' ? t('live.connOnline') : conn === 'connecting' ? t('live.connReconnecting') : t('live.connOffline')} />
            <Segmented
              ariaLabel={t('live.viewLabel')}
              value={view}
              onChange={(v) => setParam('view', v === 'table' ? null : v)}
              options={[
                { value: 'table', label: t('live.viewTable'), icon: 'results' },
                { value: 'tiles', label: t('live.viewTiles'), icon: 'dashboard' },
              ]}
            />
            <Button icon="refresh" onClick={() => void reload()} aria-label={t('common:common.refresh')}>
              {t('common:common.refresh')}
            </Button>
          </>
        }
      />

      <div className="pr-filters" style={{ marginBottom: 'var(--s-3)' }}>
        <span className="pr-filters__legend">{t('live.filters.status')}</span>
        <div className="pr-filters__group" role="group" aria-label={t('live.filters.status')}>
          <ChipToggle label={t('common:common.all')} active={status === ''} onClick={() => setParam('status', null)} />
          {STATUSES.map((s) => (
            <ChipToggle key={s} label={t(`common:status.${s}`)} active={status === s} onClick={() => setParam('status', status === s ? null : s)} />
          ))}
        </div>
      </div>

      <div className="pr-filters" style={{ marginBottom: 'var(--s-3)' }}>
        <span className="pr-filters__legend">{t('live.filters.minLevel')}</span>
        <div className="pr-filters__group" role="group" aria-label={t('live.filters.minLevel')}>
          <ChipToggle label={t('common:common.all')} active={minLevel === ''} onClick={() => setParam('level', null)} />
          {LEVELS.map((l) => (
            <ChipToggle key={l} label={t(`common:risk.${l}`)} active={minLevel === l} onClick={() => setParam('level', minLevel === l ? null : l)} />
          ))}
        </div>
        <span className="pr-filters__legend">{t('live.filters.eventType')}</span>
        <select value={eventType} onChange={(e) => setParam('event', e.target.value || null)} aria-label={t('live.filters.eventType')} style={{ width: 'auto', minHeight: 32 }}>
          <option value="">{t('common:common.all')}</option>
          {EVENT_TYPES.map((e) => (
            <option key={e} value={e}>
              {t(`common:events.${e}`, { defaultValue: e })}
            </option>
          ))}
        </select>
      </div>

      <div className="pr-filters" style={{ marginBottom: 'var(--s-4)' }}>
        <ChipToggle icon="warning" label={t('live.filters.attention')} count={counts.attention} active={onlyAttention} onClick={() => setParam('attention', onlyAttention ? null : '1')} title={t('live.filters.attentionHint')} />
        <ChipToggle icon="network" label={t('live.filters.offline')} count={counts.offline} active={onlyOffline} onClick={() => setParam('offline', onlyOffline ? null : '1')} />
        <ChipToggle icon="check" label={t('live.filters.includeCompleted')} active={includeCompleted} onClick={() => setParam('completed', includeCompleted ? null : '1')} />
        <span className="pr-filters__legend">{t('live.refresh')}</span>
        <Segmented
          ariaLabel={t('live.refresh')}
          value={refreshSec}
          onChange={(v) => setParam('refresh', v === '10' ? null : v)}
          options={REFRESH_OPTIONS.map((o) => ({ value: o, label: `${o} ${t('common:common.seconds')}` }))}
        />
        <span className="muted small">
          {t('live.updated')}: {fmtTime(lastUpdate)}
          {!visible && ` · ${t('live.paused')}`}
        </span>
        {newIncidents > 0 && (
          <button type="button" className="chip chip-btn chip--active" onClick={() => setNewIncidents(0)} aria-label={t('live.newSinceOpen', { n: newIncidents })}>
            <Icon name="bell" size={13} />
            {t('live.newSinceOpen', { n: newIncidents })}
          </button>
        )}
      </div>

      {error && <Alert kind="error" title={error.message} />}
      {loading && !data && <TableSkeleton rows={6} />}
      {data && rows.length === 0 && <EmptyState title={t('live.empty')}>{t('live.emptyHint')}</EmptyState>}

      {data && rows.length > 0 && view === 'table' && (
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">{t('live.tableCaption')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('live.columns.student')}</th>
                <th scope="col">{t('live.columns.status')}</th>
                <th scope="col">{t('live.columns.identity')}</th>
                <th scope="col">{t('live.columns.sensors')}</th>
                <th scope="col">{t('live.columns.risk')}</th>
                <th scope="col">{t('live.columns.incidents')}</th>
                <th scope="col">{t('live.columns.lastEvent')}</th>
                <th scope="col">{t('live.columns.heartbeat')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.session_id} className={p.risk.level === 'high' ? 'row--danger' : p.offline ? 'row--warning' : undefined}>
                  <td>
                    <div className="pr-person">
                      <Initials name={p.user.full_name} />
                      <span>
                        <Link className="link" to={`/proctor/sessions/${p.session_id}`}>
                          {p.user.full_name}
                        </Link>
                        <div className="muted small">{p.user.student_id ?? ''}</div>
                        {canWatch(p) && (
                          <Button size="sm" icon="eye" className="pr-watch" onClick={() => setWatching(p)} aria-label={t('liveView.watchName', { name: p.user.full_name })}>
                            {t('liveView.watch')}
                          </Button>
                        )}
                      </span>
                    </div>
                  </td>
                  <td>
                    <Badge tone={statusTone(p.status)} dot={p.status === 'IN_PROGRESS'} pulse={p.status === 'IN_PROGRESS'}>
                      {t(`common:status.${p.status}`, { defaultValue: p.status })}
                    </Badge>
                    {p.offline && p.offline_since && <div className="muted small">{t('live.offline', { s: Math.round((Date.now() - Date.parse(p.offline_since)) / 1000) })}</div>}
                  </td>
                  <td>
                    <Badge tone={statusTone(p.identity_status)}>{t(`common:status.${p.identity_status}`, { defaultValue: p.identity_status })}</Badge>
                  </td>
                  <td>
                    <div className="sensor-bar">
                      {sensorsOf(p)}
                      {p.ai_fallback && <Badge tone="warning">{t('common:sensor.wasm')}</Badge>}
                    </div>
                  </td>
                  <td>
                    <RiskMeter score={riskOf(p)} level={p.risk.level} compact />
                    <div className="muted small">{p.risk.top_factors.slice(0, 3).map((f) => f.signal).join(', ')}</div>
                  </td>
                  <td>{incidentBadges(p)}</td>
                  <td>{lastEvent(p)}</td>
                  <td className="small">{fmtTime(p.last_heartbeat_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data && rows.length > 0 && view === 'tiles' && (
        <div className="pr-tiles">
          {rows.map((p) => (
            <div key={p.session_id} className="pr-tile-wrap">
            <Link className={`pr-tile ${p.risk.level === 'high' ? 'row--danger' : ''}`} to={`/proctor/sessions/${p.session_id}`} aria-label={`${p.user.full_name} · ${t('common:risk.score')} ${Math.round(riskOf(p) * 100)}%`}>
              <div className="row gap between top">
                <div className="pr-person">
                  <Initials name={p.user.full_name} />
                  <span>
                    <div className="pr-tile__name">{p.user.full_name}</div>
                    <div className="pr-tile__meta">{p.user.student_id ?? ''}</div>
                  </span>
                </div>
                <Badge tone={statusTone(p.status)} dot={p.status === 'IN_PROGRESS'} pulse={p.status === 'IN_PROGRESS'}>
                  {t(`common:status.${p.status}`, { defaultValue: p.status })}
                </Badge>
              </div>
              <RiskMeter score={riskOf(p)} level={p.risk.level} technical={p.risk.technical_score} />
              <div className="sensor-bar">
                {sensorsOf(p)}
                {p.ai_fallback && <Badge tone="warning">{t('common:sensor.wasm')}</Badge>}
              </div>
              {incidentBadges(p)}
              <div className="pr-tile__meta">
                {t('live.columns.lastEvent')}: {p.last_events[0] ? `${t(`common:events.${p.last_events[0].event_type}`, { defaultValue: p.last_events[0].event_type })} · ${fmtTime(p.last_events[0].started_at)}` : '—'}
              </div>
              <div className="pr-tile__meta">
                {t('live.columns.heartbeat')}: {fmtTime(p.last_heartbeat_at)}
              </div>
            </Link>
            {/* кнопка — рядом со ссылкой, а не внутри неё: вложенные интерактивные элементы недоступны */}
            {canWatch(p) && (
              <Button size="sm" icon="eye" className="pr-tile__watch" onClick={() => setWatching(p)} aria-label={t('liveView.watchName', { name: p.user.full_name })}>
                {t('liveView.watch')}
              </Button>
            )}
            </div>
          ))}
        </div>
      )}

      {data && (
        <p className="muted small">
          {t('common:common.total')}: {rows.length} / {counts.total} · {t('common:risk.disclaimer')}
        </p>
      )}
      {watching && (
        <LiveViewModal sessionId={watching.session_id} studentName={watching.user.full_name} screenAllowed={watching.screen_monitoring} onClose={() => setWatching(null)} />
      )}
    </div>
  );
}
