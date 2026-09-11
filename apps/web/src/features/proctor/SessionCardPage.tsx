/**
 * Карточка студента (ТЗ §9): статус идентификации, датчики, объяснение риска, инциденты, evidence,
 * временная шкала и сообщения. Все действия проктора подтверждаются и фиксируются в аудите.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { WsEnvelope } from '@proctoring/contracts';
import './proctor.css';
import { proctorApi, type Incident, type RiskExplanation as RiskExplanationOut, type TimelineItem } from './api';
import { IncidentCard } from './IncidentCard';
import { RiskPanel } from './RiskPanel';
import { EvidenceModal, Initials } from './components';
import { useApi } from '@/shared/hooks/useApi';
import { useAuth } from '@/app/auth/store';
import { WsClient } from '@/shared/api/ws';
import { Card, PageHeader, Stat, EmptyState } from '@/shared/ui/Card';
import { LiveViewModal } from './LiveViewModal';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { Button } from '@/shared/ui/Button';
import { Field } from '@/shared/ui/Field';
import { Modal } from '@/shared/ui/Modal';
import { Alert } from '@/shared/ui/Alert';
import { Tabs } from '@/shared/ui/Tabs';
import { Skeleton } from '@/shared/ui/Skeleton';
import { Spinner } from '@/shared/ui/Spinner';
import { RiskExplanation } from '@/shared/ui/RiskExplanation';
import { SessionTimeline } from '@/shared/ui/SessionTimeline';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime, fmtDuration, fmtTime } from '@/shared/utils/format';
import { ApiError } from '@/shared/api/client';

const SENSOR_KEYS = ['camera', 'mic', 'screen_share', 'network', 'fullscreen'] as const;
const ACTIVE_STATUSES = ['IN_PROGRESS', 'TEMP_OFFLINE', 'READY', 'IDENTITY_CHECK', 'SYSTEM_CHECK', 'CREATED'];

export function SessionCardPage() {
  const { t, i18n } = useTranslation(['proctor', 'common']);
  const { sessionId = '' } = useParams();
  const has = useAuth((s) => s.has);
  const toast = useToast();

  const { data, loading, reload, error } = useApi(() => proctorApi.card(sessionId), [sessionId], { intervalMs: 15000 });
  const { data: risk, reload: reloadRisk } = useApi<RiskExplanationOut | null>(() => (has('risk:read') ? proctorApi.risk(sessionId) : Promise.resolve(null)), [sessionId]);
  const { data: templates } = useApi(() => (has('proctor:message') ? proctorApi.templates().catch(() => ({}) as Record<string, Record<string, string>>) : Promise.resolve({} as Record<string, Record<string, string>>)), [sessionId]);

  const [tab, setTab] = useState('risk');
  const [watching, setWatching] = useState(false);
  const [timeline, setTimeline] = useState<TimelineItem[] | null>(null);
  const [msgText, setMsgText] = useState('');
  const [msgKind, setMsgKind] = useState('warning');
  const [sending, setSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState({ severity: 'medium', comment: '', observed_type: '' });
  const [terminateOpen, setTerminateOpen] = useState(false);
  const [terminateReason, setTerminateReason] = useState('');
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideComment, setOverrideComment] = useState('');
  const [evidenceId, setEvidenceId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if ((tab === 'timeline' || tab === 'evidence') && !timeline) {
      void proctorApi
        .timeline(sessionId)
        .then((r) => setTimeline(r.items))
        .catch(() => setTimeline([]));
    }
  }, [tab, timeline, sessionId]);

  useEffect(() => {
    if (!data) return;
    const ws = new WsClient({ path: `/proctor?exam_id=${data.participant.exam_id}` });
    ws.on('*', (m: WsEnvelope) => {
      if (m.session_id !== sessionId) return;
      if (['incident.created', 'incident.reviewed', 'session.status', 'session.terminated'].includes(m.type)) {
        void reload();
        setTimeline(null);
      }
      if (m.type === 'risk.updated') void reloadRisk();
    });
    ws.connect();
    return () => ws.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.participant.exam_id, sessionId]);

  const mediaItems = useMemo(() => (timeline ?? []).filter((i) => i.kind === 'media' && i.id), [timeline]);

  async function run(fn: () => Promise<unknown>, okMsg?: string) {
    setErrorMsg(null);
    setBusy(true);
    try {
      await fn();
      if (okMsg) toast.success(okMsg);
      await reload();
      setTimeline(null);
      return true;
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : t('common:errors.generic');
      setErrorMsg(msg);
      toast.error(t('common:errors.generic'), msg);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function sendTemplate(key: string) {
    setSending(true);
    await run(() => proctorApi.message(sessionId, { kind: msgKind, template: key }), t('card.sent'));
    setSending(false);
  }

  if (loading && !data) {
    return (
      <div className="page">
        <Skeleton variant="title" />
        <Skeleton variant="card" count={2} />
      </div>
    );
  }
  if (error) return <Alert kind="error" title={error.message} />;
  if (!data) return null;

  const p = data.participant;
  const sensors = (p.sensor_status ?? {}) as Record<string, string | boolean | number>;
  const incidents = data.incidents;
  const active = ACTIVE_STATUSES.includes(p.status);
  const openIncidents = incidents.filter((i) => ['NEEDS_REVIEW', 'NEW', 'AUTO_GROUPED'].includes(i.status)).length;
  const templateEntries = Object.entries(templates ?? {});

  return (
    <div className="page">
      <PageHeader
        breadcrumbs={
          <Link className="link" to={`/proctor/live/${p.exam_id}`}>
            ← {t('live.participants')}
          </Link>
        }
        title={
          <span className="pr-person">
            <Initials name={p.user.full_name} />
            <span>{p.user.full_name}</span>
          </span>
        }
        subtitle={
          <span className="row gap wrap">
            <span>{data.exam.title}</span>
            <span>· {p.user.student_id ?? '—'}</span>
            <Badge tone={statusTone(p.status)} dot={p.status === 'IN_PROGRESS'} pulse={p.status === 'IN_PROGRESS'}>
              {t(`common:status.${p.status}`, { defaultValue: p.status })}
            </Badge>
            <Badge tone={statusTone(p.identity_status)}>{t(`common:status.${p.identity_status}`, { defaultValue: p.identity_status })}</Badge>
            <Badge tone="info">{t(`common:mode.${data.exam.proctoring_mode}`, { defaultValue: data.exam.proctoring_mode })}</Badge>
          </span>
        }
        actions={
          <div className="pr-actions">
            {has('proctor:live') && p.live_video_allowed && ['IDENTITY_CHECK', 'READY', 'IN_PROGRESS', 'TEMP_OFFLINE'].includes(p.status) && !p.offline && (
              <Button variant="primary" icon="eye" onClick={() => setWatching(true)}>
                {t('liveView.watch')}
              </Button>
            )}
            {has('incidents:create_manual') && active && (
              <Button icon="flag" onClick={() => setManualOpen(true)}>
                {t('card.manual')}
              </Button>
            )}
            {has('proctor:live') && p.identity_status !== 'VERIFIED' && p.identity_status !== 'NOT_REQUIRED' && (
              <Button icon="shield" onClick={() => setOverrideOpen(true)}>
                {t('card.identityOverride')}
              </Button>
            )}
            {has('proctor:terminate') && active && (
              <Button variant="danger" icon="close" onClick={() => setTerminateOpen(true)}>
                {t('card.terminate')}
              </Button>
            )}
          </div>
        }
      />

      {errorMsg && <Alert kind="error" title={errorMsg} onClose={() => setErrorMsg(null)} />}

      <div className="grid grid--stats">
        <Stat icon="ai" label={t('common:risk.score')} value={`${Math.round(Math.max(p.risk.score, p.risk.academic_score) * 100)}%`} tone={p.risk.level === 'high' ? 'danger' : p.risk.level === 'medium' ? 'warning' : 'default'} hint={t(`common:risk.${p.risk.level}`)} />
        <Stat icon="incident" label={t('card.incidents')} value={incidents.length} tone={openIncidents ? 'warning' : 'default'} hint={t('incident.kpiOpen') + `: ${openIncidents}`} />
        <Stat icon="clock" label={t('card.started')} value={fmtTime(p.started_at)} hint={`${t('card.deadline')}: ${fmtTime(p.deadline_at)}`} />
        <Stat icon="network" label={t('card.reconnects')} value={p.reconnect_count} tone={p.reconnect_count > 3 ? 'warning' : 'default'} hint={p.offline && p.offline_since ? t('live.offline', { s: Math.round((Date.now() - Date.parse(p.offline_since)) / 1000) }) : t('live.updated')} />
        <Stat icon="monitoring" label={t('live.columns.heartbeat')} value={fmtTime(p.last_heartbeat_at)} tone={p.offline ? 'warning' : 'default'} />
        <Stat icon="camera" label={t('card.evidence')} value={data.media_count} />
      </div>

      <div className="grid grid--2" style={{ marginTop: 'var(--s-4)' }}>
        <Card title={t('card.sensors')} icon="monitoring">
          <div className="sensor-bar">
            {SENSOR_KEYS.map((k) => {
              const state = String(sensors[k] ?? 'unknown');
              return (
                <span key={k} className={`sensor sensor--${state}`}>
                  {t(`common:sensor.${k}`)}: {t(`common:sensor.${state}`, { defaultValue: state })}
                </span>
              );
            })}
            {sensors.ai_backend ? (
              <span className={`sensor ${p.ai_fallback ? 'sensor--degraded' : 'sensor--ok'}`}>
                {t('common:sensor.ai')}: {String(sensors.ai_backend)}
                {sensors.ai_fps ? ` · ${String(sensors.ai_fps)} fps` : ''}
              </span>
            ) : null}
          </div>
          {p.ai_fallback && <p className="muted small">{t('card.aiFallback')}</p>}
          <p className="muted small">
            {p.live_video_allowed ? t('live.liveVideo') : t('live.liveVideoOff')} · {p.screen_monitoring ? t('live.screen') : t('dash.screenOff')}
          </p>
          <h3 className="small">{t('card.identityChecks')}</h3>
          {data.identity_checks.length === 0 ? (
            <p className="muted small">{t('common:common.none')}</p>
          ) : (
            <ul className="timeline">
              {data.identity_checks.map((c) => (
                <li key={c.id} className={c.result === 'passed' ? 'low' : c.result === 'failed' ? 'high' : 'medium'}>
                  <span className="small">
                    {fmtDateTime(c.created_at)} — {c.check_type}:{' '}
                    <Badge tone={c.result === 'passed' ? 'success' : c.result === 'retry' ? 'warning' : 'danger'}>{t(`common:status.${c.result}`, { defaultValue: c.result })}</Badge>{' '}
                    {c.confidence !== null ? `${Math.round(c.confidence * 100)}%` : ''} {c.quality_score !== null ? `q ${Math.round(c.quality_score * 100)}%` : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {has('proctor:live') && p.identity_status !== 'VERIFIED' && p.identity_status !== 'NOT_REQUIRED' && <p className="muted small">{t('card.identityOverrideHint')}</p>}
        </Card>

        <Card title={t('card.message')} icon="send" ornament>
          {!has('proctor:message') ? (
            <p className="muted small">{t('common:common.notAvailable')}</p>
          ) : (
            <div className="stack">
              <Field label={t('card.messageKind')} htmlFor="msg-kind">
                <select id="msg-kind" value={msgKind} onChange={(e) => setMsgKind(e.target.value)} style={{ width: 'auto' }}>
                  <option value="warning">{t('card.kindWarning')}</option>
                  <option value="info">{t('card.kindInfo')}</option>
                </select>
              </Field>
              <p className="muted small" style={{ margin: 0 }}>{t('card.templatesHint')}</p>
              <div className="pr-templates">
                {templateEntries.map(([key, texts]) => (
                  <button key={key} type="button" className="pr-template" disabled={sending} onClick={() => void sendTemplate(key)}>
                    <span className="pr-template__name">{t(`card.templates.${key}`, { defaultValue: key })}</span>
                    <span className="pr-template__text">{texts[i18n.language] ?? texts.ru}</span>
                  </button>
                ))}
                {templateEntries.length === 0 && <p className="muted small">{t('common:common.none')}</p>}
              </div>
              <p className="muted small" style={{ margin: 0 }}>{t('common:footer.principle')}</p>
            </div>
          )}
        </Card>
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { key: 'risk', label: t('common:risk.explain') },
          { key: 'incidents', label: t('card.incidents'), count: incidents.length },
          { key: 'evidence', label: t('card.evidence'), count: data.media_count },
          { key: 'messages', label: t('card.messages'), count: data.messages.length },
          { key: 'timeline', label: t('card.timeline') },
        ]}
      />

      {tab === 'risk' && (
        <Card title={t('common:risk.explain')} icon="ai">
          {risk ? (
            <div className="stack">
              <RiskPanel r={risk} />
              <details>
                <summary>{t('risk.detailed')}</summary>
                <RiskExplanation data={risk} />
              </details>
            </div>
          ) : (
            <p className="muted">{t('common:common.notAvailable')}</p>
          )}
        </Card>
      )}

      {tab === 'incidents' && (
        <div className="stack">
          {incidents.length === 0 && <EmptyState title={t('card.noIncidents')}>{t('card.noIncidentsHint')}</EmptyState>}
          {incidents.map((i: Incident) => (
            <IncidentCard key={i.id} incident={i} onChanged={() => void reload()} />
          ))}
        </div>
      )}

      {tab === 'evidence' && (
        <Card title={t('card.evidence')} icon="camera">
          {!timeline && <Spinner />}
          {timeline && mediaItems.length === 0 && <EmptyState title={t('card.noEvidence')}>{t('evidence.emptyHint')}</EmptyState>}
          <div className="pr-evidence">
            {mediaItems.map((m) => (
              <div key={m.id} className="pr-evidence__item">
                <div className="row gap wrap small">
                  <Badge tone={statusTone(String(m.data.status ?? ''))}>{m.title}</Badge>
                  <Badge tone={m.data.sha256_verified ? 'success' : 'warning'}>{m.data.sha256_verified ? t('card.verified') : t('card.unverified')}</Badge>
                </div>
                <span className="muted small">
                  {fmtDateTime(m.ts)} · {fmtDuration(Number(m.data.duration_ms ?? 0) / 1000)}
                </span>
                {has('evidence:read') ? (
                  <Button size="sm" icon="eye" onClick={() => setEvidenceId(m.id)}>
                    {t('card.play')}
                  </Button>
                ) : (
                  <span className="muted small">{t('common:common.notAvailable')}</span>
                )}
              </div>
            ))}
          </div>
          <p className="muted small">{t('evidence.auditText')}</p>
        </Card>
      )}

      {tab === 'messages' && (
        <div className="grid grid--2">
          <Card title={t('card.custom')} icon="send">
            {!has('proctor:message') ? (
              <p className="muted small">{t('common:common.notAvailable')}</p>
            ) : (
              <div className="stack">
                <Field label={t('card.custom')} htmlFor="msg-text" hint={t('card.customHint')}>
                  <textarea id="msg-text" rows={3} value={msgText} onChange={(e) => setMsgText(e.target.value)} />
                </Field>
                <Button
                  variant="primary"
                  icon="send"
                  loading={busy}
                  disabled={msgText.trim().length < 3}
                  onClick={() => void run(() => proctorApi.message(sessionId, { kind: msgKind, text: msgText }), t('card.sent')).then((ok) => ok && setMsgText(''))}
                >
                  {t('card.send')}
                </Button>
              </div>
            )}
          </Card>
          <Card title={t('card.messages')} icon="bell">
            {data.messages.length === 0 ? (
              <p className="muted small">{t('common:common.none')}</p>
            ) : (
              <ul className="timeline">
                {data.messages.map((m) => (
                  <li key={m.id} className={m.kind === 'warning' ? 'medium' : 'low'}>
                    <span className="small">
                      {fmtDateTime(m.created_at)} — {m.text}
                    </span>{' '}
                    <Badge tone={m.read_at ? 'success' : 'neutral'}>{m.read_at ? t('card.read') : t('card.unread')}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}

      {tab === 'timeline' && (
        <Card title={t('card.timeline')} icon="clock">
          {!timeline && <Spinner />}
          {timeline && <SessionTimeline items={timeline} onSelect={(it) => (it.kind === 'media' && it.id ? setEvidenceId(it.id) : setTab('incidents'))} />}
        </Card>
      )}

      <EvidenceModal mediaId={evidenceId} onClose={() => setEvidenceId(null)} />

      <Modal
        open={manualOpen}
        title={t('card.manual')}
        onClose={() => setManualOpen(false)}
        footer={
          <>
            <Button onClick={() => setManualOpen(false)}>{t('common:common.cancel')}</Button>
            <Button variant="primary" loading={busy} disabled={manual.comment.trim().length < 3} onClick={() => void run(() => proctorApi.manualIncident(sessionId, { severity: manual.severity, comment: manual.comment, observed_type: manual.observed_type || null }), t('card.manualCreated')).then((ok) => ok && setManualOpen(false))}>
              {t('card.create')}
            </Button>
          </>
        }
      >
        <div className="stack">
          <Alert kind="info">{t('card.manualHint')}</Alert>
          <Field label={t('card.manualComment')} htmlFor="man-comment" required>
            <textarea id="man-comment" rows={3} value={manual.comment} onChange={(e) => setManual({ ...manual, comment: e.target.value })} />
          </Field>
          <Field label={t('card.manualSeverity')} htmlFor="man-sev">
            <select id="man-sev" value={manual.severity} onChange={(e) => setManual({ ...manual, severity: e.target.value })}>
              {['low', 'medium', 'high'].map((s) => (
                <option key={s} value={s}>
                  {t(`common:severity.${s}`)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('card.manualType')} htmlFor="man-type">
            <input id="man-type" value={manual.observed_type} onChange={(e) => setManual({ ...manual, observed_type: e.target.value.toUpperCase() })} placeholder="MULTIPLE_SPEAKERS" />
          </Field>
        </div>
      </Modal>

      <Modal
        open={terminateOpen}
        title={t('card.terminate')}
        onClose={() => setTerminateOpen(false)}
        footer={
          <>
            <Button onClick={() => setTerminateOpen(false)}>{t('common:common.cancel')}</Button>
            <Button variant="danger" loading={busy} disabled={terminateReason.trim().length < 3} onClick={() => void run(() => proctorApi.terminate(sessionId, terminateReason), t('card.terminated')).then((ok) => ok && setTerminateOpen(false))}>
              {t('card.terminate')}
            </Button>
          </>
        }
      >
        <div className="stack">
          <Alert kind="warning" title={t('card.terminateConfirm')} />
          <Field label={t('card.terminateReason')} htmlFor="term-reason" required>
            <input id="term-reason" value={terminateReason} onChange={(e) => setTerminateReason(e.target.value)} />
          </Field>
        </div>
      </Modal>

      <Modal
        open={overrideOpen}
        title={t('card.identityOverride')}
        onClose={() => setOverrideOpen(false)}
        footer={
          <>
            <Button onClick={() => setOverrideOpen(false)}>{t('common:common.cancel')}</Button>
            <Button variant="primary" loading={busy} disabled={overrideComment.trim().length < 3} onClick={() => void run(() => proctorApi.identityOverride(sessionId, true, overrideComment), t('card.identityVerified')).then((ok) => ok && setOverrideOpen(false))}>
              {t('common:common.confirm')}
            </Button>
          </>
        }
      >
        <div className="stack">
          <Alert kind="info">{t('card.identityOverrideHint')}</Alert>
          <Field label={t('incident.comment')} htmlFor="ovr-comment" required>
            <input id="ovr-comment" value={overrideComment} onChange={(e) => setOverrideComment(e.target.value)} />
          </Field>
        </div>
      </Modal>
      {watching && <LiveViewModal sessionId={p.session_id} studentName={p.user.full_name} screenAllowed={p.screen_monitoring} onClose={() => setWatching(false)} />}
    </div>
  );
}
