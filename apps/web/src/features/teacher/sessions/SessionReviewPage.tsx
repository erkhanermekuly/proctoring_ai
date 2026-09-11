/**
 * Обзор сессии студента (ТЗ §8): risk score с объяснением (§15, §27), временная шкала, инциденты с review
 * (CONFIRMED/REJECTED/INCONCLUSIVE) и эскалацией, evidence-клипы (просмотр аудируется, §16), ответы.
 * Двухколоночный макет: слева вкладки с материалами сессии, справа постоянная сводка риска.
 * AI-вердикт OpenProctorAI и решение «Засчитать/Аннулировать» с причиной — в боковой панели (ADR-022, ADR-003).
 * Override отдельных ответов — административная процедура (§11), здесь не реализуется.
 */
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { teacherApi, isUnavailable, type Incident, type ReviewDecision } from '../api';
import { AnswerView } from '../AnswerView';
import { ErrorAlert, eventLabel, fmtScore, short, useHas } from '../common';
import { MetaItem } from '../ui';
import { VerdictPanel } from '../verdict';
import { useApi } from '@/shared/hooks/useApi';
import { Card, PageHeader, Stat, EmptyState } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Badge, severityTone, statusTone } from '@/shared/ui/Badge';
import { Tabs } from '@/shared/ui/Tabs';
import { Spinner } from '@/shared/ui/Spinner';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { SplitLayout } from '@/shared/ui/SplitLayout';
import { Alert } from '@/shared/ui/Alert';
import { Field } from '@/shared/ui/Field';
import { useToast } from '@/shared/ui/Toast';
import { RiskExplanation } from '@/shared/ui/RiskExplanation';
import { SessionTimeline, type TimelineItem } from '@/shared/ui/SessionTimeline';
import { RiskTimelineChart } from '@/shared/ui/RiskTimelineChart';
import { fmtDateTime, fmtDuration } from '@/shared/utils/format';

const TABS = ['overview', 'risk', 'incidents', 'timeline', 'answers'] as const;
type Tab = (typeof TABS)[number];

export function SessionReviewPage() {
  const { t } = useTranslation(['teacher', 'common']);
  const { sessionId = '' } = useParams();
  const [tab, setTab] = useState<Tab>('overview');
  const [focusIncident, setFocusIncident] = useState<string | null>(null);
  const { data: session, loading, error, setData: setSession } = useApi(() => teacherApi.session(sessionId), [sessionId]);
  const { data: student } = useApi(() => (session ? teacherApi.user(session.user_id) : Promise.resolve(null)), [session?.user_id]);
  const { data: risk, error: riskError } = useApi(() => teacherApi.sessionRisk(sessionId), [sessionId]);
  const { data: riskTimeline } = useApi(() => teacherApi.sessionRiskTimeline(sessionId).catch(() => null), [sessionId]);
  const { data: timeline, error: timelineError } = useApi(() => teacherApi.sessionTimeline(sessionId), [sessionId]);
  const { data: incidents, error: incError, setData: setIncidents } = useApi(() => teacherApi.sessionIncidents(sessionId), [sessionId]);

  if (loading && !session) return <CardsSkeleton count={3} />;
  if (error) return <div className="page"><ErrorAlert error={error} /></div>;
  if (!session) return null;

  const answers = new Map(session.answers.map((a) => [a.question_id, a]));
  const openIncident = (item: TimelineItem) => {
    if (item.kind === 'incident' && item.id) {
      setFocusIncident(item.id);
      setTab('incidents');
    } else if (item.kind === 'media' && typeof item.data.incident_id === 'string') {
      setFocusIncident(item.data.incident_id);
      setTab('incidents');
    }
  };
  const riskUnavailable = riskError && (isUnavailable(riskError) || (riskError as { status?: number }).status === 403);
  const confirmed = (incidents ?? []).filter((i) => i.status === 'CONFIRMED').length;
  const technical = (incidents ?? []).filter((i) => i.is_technical).length;
  const tabs = TABS.map((k) => ({
    key: k,
    label: t(`session.tabs.${k}`),
    count: k === 'incidents' ? incidents?.length : k === 'answers' ? session.questions.length : undefined,
  }));

  return (
    <div className="page">
      <PageHeader
        breadcrumbs={
          <>
            <Link to="/teacher">{t('common:nav.exams')}</Link>
            <span className="breadcrumbs__sep" aria-hidden="true">
              /
            </span>
            <Link to={`/teacher/exams/${session.exam_id}?tab=sessions`}>{session.exam_title}</Link>
            <span className="breadcrumbs__sep" aria-hidden="true">
              /
            </span>
            <span>{student?.full_name ?? short(session.user_id)}</span>
          </>
        }
        title={`${student?.full_name ?? short(session.user_id)} — ${session.exam_title}`}
        subtitle={
          <span className="row gap wrap small">
            <Badge tone={statusTone(session.status)}>{t(`common:status.${session.status}`)}</Badge>
            <Badge tone="info">{t(`common:mode.${session.proctoring_mode}`, { defaultValue: session.proctoring_mode })}</Badge>
            <MetaItem icon="refresh">
              {t('sessions.attempt')} {session.attempt_no}
            </MetaItem>
            <MetaItem icon="clock">{fmtDateTime(session.started_at)}</MetaItem>
          </span>
        }
      />
      <SplitLayout
        sideWidth={360}
        side={
          <aside className="stack">
            {(session.status === 'COMPLETED' || session.status === 'TERMINATED') && (
              <Card title={t('verdict.title')} icon="grading">
                <VerdictPanel
                  sessionId={session.id}
                  data={{ verdict: session.verdict ?? null, verdict_override: session.verdict_override ?? null, override_reason: session.override_reason ?? null, override_at: session.override_at ?? null, ai_summary: session.ai_summary ?? null }}
                  onChange={(v) => setSession((prev) => (prev ? { ...prev, ...v } : prev))}
                />
              </Card>
            )}
            <Card title={t('session.panel.risk')} icon="shield" ornament>
              {risk && <RiskExplanation data={risk} compact />}
              {!risk && !riskError && <Spinner />}
              {riskError && (riskUnavailable ? <Alert kind="info" title={t('session.riskUnavailable')} /> : <ErrorAlert error={riskError} />)}
            </Card>
            <Card title={t('session.panel.incidents')} icon="incident">
              <div className="grid grid--stats">
                <Stat icon="incident" label={t('session.incidentsCount', { n: incidents?.length ?? 0 })} value={incidents?.length ?? '—'} />
                <Stat icon="check" label={t('common:status.CONFIRMED')} value={confirmed} tone={confirmed > 0 ? 'warning' : 'default'} />
                <Stat icon="network" label={t('common:severity.technical')} value={technical} />
              </div>
              <p className="muted small">{t('session.technicalNote')}</p>
            </Card>
            {riskTimeline && riskTimeline.points.length > 0 && (
              <Card title={t('session.riskTimeline')} icon="monitoring">
                <RiskTimelineChart points={riskTimeline.points} height={140} />
              </Card>
            )}
          </aside>
        }
      >
        <div className="stack">
          <Tabs tabs={tabs} value={tab} onChange={(k) => setTab(k as Tab)} />
          {tab === 'overview' && (
            <div className="stack">
              <Card title={t('session.panel.summary')} icon="dashboard">
                <div className="grid grid--stats">
                  <Stat icon="results" label={t('sessions.score')} value={fmtScore(session.score, session.max_score)} />
                  <Stat icon="grading" label={t('common:nav.grading')} value={t(`common:status.${session.grading_status}`, { defaultValue: session.grading_status })} />
                  <Stat icon="user" label={t('sessions.identity')} value={t(`common:status.${session.identity_status}`, { defaultValue: session.identity_status })} />
                  <Stat icon="clock" label={t('sessions.started')} value={fmtDateTime(session.started_at)} />
                  <Stat icon="check" label={t('sessions.completed')} value={fmtDateTime(session.completed_at ?? session.terminated_at)} />
                  <Stat icon="monitoring" label={t('session.duration')} value={`${session.duration_minutes}${session.extra_time_minutes ? ` + ${session.extra_time_minutes}` : ''} ${t('common:common.minutes')}`} />
                  <Stat icon="network" label={t('session.reconnects')} value={session.reconnect_count} tone={session.reconnect_count > 0 ? 'warning' : 'default'} />
                  <Stat icon="network" label={t('session.offlineTotal')} value={fmtDuration(session.offline_seconds_total)} />
                </div>
                {session.termination_reason && <Alert kind="warning" title={t('session.terminated', { reason: session.termination_reason })} />}
                <p className="muted small">{t('session.technicalNote')}</p>
              </Card>
              <Card title={t('session.versions')} icon="audit">
                <dl className="grid grid--3 small">
                  <div>
                    <dt className="muted">{t('session.policyVersion')}</dt>
                    <dd>{session.policy_version ?? '—'}</dd>
                  </div>
                  <div>
                    <dt className="muted">{t('session.aiProfileVersion')}</dt>
                    <dd>{session.ai_profile_version ?? '—'}</dd>
                  </div>
                  <div>
                    <dt className="muted">{t('session.consent')}</dt>
                    <dd>
                      {session.consent_version ?? '—'} · {fmtDateTime(session.consent_accepted_at)}
                    </dd>
                  </div>
                  {Object.entries(session.requirements.model_versions ?? {}).map(([k, v]) => (
                    <div key={k}>
                      <dt className="muted">{k}</dt>
                      <dd className="mono">{v}</dd>
                    </div>
                  ))}
                </dl>
                <p className="muted small">{t('session.versionsHint')}</p>
              </Card>
            </div>
          )}
          {tab === 'risk' && (
            <div className="stack">
              <Card title={t('common:risk.explain')} icon="shield">
                {risk && <RiskExplanation data={risk} />}
                {!risk && !riskError && <Spinner />}
                {riskError && (riskUnavailable ? <Alert kind="info" title={t('session.riskUnavailable')} /> : <ErrorAlert error={riskError} />)}
              </Card>
              {riskTimeline && riskTimeline.points.length > 0 && (
                <Card title={t('session.riskTimeline')} icon="monitoring">
                  <RiskTimelineChart points={riskTimeline.points} />
                </Card>
              )}
            </div>
          )}
          {tab === 'incidents' && (
            <div className="stack">
              <Alert kind="info">{t('session.reviewNote')}</Alert>
              <ErrorAlert error={incError} />
              {incidents && incidents.length === 0 && <EmptyState title={t('session.noIncidents')} />}
              {incidents?.map((inc) => (
                <IncidentCard
                  key={inc.id}
                  incident={inc}
                  expanded={focusIncident === inc.id}
                  onToggle={() => setFocusIncident(focusIncident === inc.id ? null : inc.id)}
                  onUpdate={(u) => setIncidents((prev) => (prev ?? []).map((x) => (x.id === u.id ? { ...x, ...u } : x)))}
                />
              ))}
            </div>
          )}
          {tab === 'timeline' && (
            <Card title={t('session.panel.timeline')} icon="audit">
              <ErrorAlert error={timelineError} />
              {timeline ? <SessionTimeline items={timeline.items} onSelect={openIncident} selectedId={focusIncident} /> : !timelineError && <Spinner />}
            </Card>
          )}
          {tab === 'answers' && (
            <div className="stack">
              <p className="muted small">{t('session.answersHint')}</p>
              {session.questions.map((q) => {
                const a = answers.get(q.question_id);
                return (
                  <Card
                    key={q.question_id}
                    icon="question"
                    title={`${q.position}. ${q.text}`}
                    actions={
                      <Badge tone="neutral">
                        {t(`questionTypes.${q.question_type}`, { defaultValue: q.question_type })} · {q.points} {t('questions.pointsShort')}
                      </Badge>
                    }
                  >
                    {q.media_url && (
                      <p className="small">
                        <a href={q.media_url} target="_blank" rel="noreferrer noopener">
                          {t('questions.mediaUrl')}
                        </a>
                      </p>
                    )}
                    <AnswerView type={q.question_type} answer={a?.answer ?? null} options={q.options} config={q.config} />
                    {a && (
                      <p className="muted small" style={{ marginTop: '0.5rem' }}>
                        {t('session.answerMeta', { v: a.version, at: fmtDateTime(a.updated_at) })} {a.is_final && <Badge tone="success">{t('session.final')}</Badge>}
                      </p>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      </SplitLayout>
    </div>
  );
}

function IncidentCard({ incident, expanded, onToggle, onUpdate }: { incident: Incident; expanded: boolean; onToggle: () => void; onUpdate: (i: Incident) => void }) {
  const { t } = useTranslation(['teacher', 'common']);
  const has = useHas();
  const toast = useToast();
  const { data: detail, error, reload } = useApi(() => teacherApi.incident(incident.id), [incident.id, incident.status], { enabled: expanded });
  const [decision, setDecision] = useState<ReviewDecision>('CONFIRMED');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [actError, setActError] = useState<unknown>(null);
  const [video, setVideo] = useState<{ id: string; url: string; type: string | null } | null>(null);
  const [mediaError, setMediaError] = useState<unknown>(null);
  const factors = Object.entries(incident.factors ?? {});
  const finalStates = ['RESOLVED'];
  const canReview = has('incidents:review') && !finalStates.includes(incident.status);

  async function review() {
    setBusy('review');
    setActError(null);
    try {
      onUpdate(await teacherApi.review(incident.id, { decision, comment: comment.trim() || null }));
      setComment('');
      void reload();
      toast.success(t('session.reviewSaved'), t(`common:status.${decision}`));
    } catch (e) {
      setActError(e);
    } finally {
      setBusy(null);
    }
  }
  async function escalate() {
    setBusy('escalate');
    setActError(null);
    try {
      onUpdate(await teacherApi.escalate(incident.id, { to: 'committee', comment: comment.trim() || null }));
      void reload();
      toast.success(t('session.escalated'));
    } catch (e) {
      setActError(e);
    } finally {
      setBusy(null);
    }
  }
  async function view(mediaId: string, contentType: string | null) {
    setBusy(mediaId);
    setMediaError(null);
    try {
      const d = await teacherApi.mediaDownload(mediaId, 'view');
      setVideo({ id: mediaId, url: d.url, type: d.content_type ?? contentType });
    } catch (e) {
      setMediaError(e);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card
      tone={incident.is_technical ? undefined : incident.severity === 'high' ? 'danger' : incident.severity === 'medium' ? 'warning' : undefined}
      title={
        <span className="row gap wrap">
          <Badge tone={severityTone(incident.severity, incident.is_technical)}>{incident.is_technical ? t('common:severity.technical') : t(`common:severity.${incident.severity}`)}</Badge>
          {eventLabel(t, incident.incident_type)}
          <Badge tone={statusTone(incident.status)}>{t(`common:status.${incident.status}`, { defaultValue: incident.status })}</Badge>
          {incident.escalated && <Badge tone="warning">{t('session.escalatedTo', { to: incident.escalated_to ?? '' })}</Badge>}
        </span>
      }
      actions={
        <Button size="sm" icon="eye" onClick={onToggle} aria-expanded={expanded}>
          {expanded ? t('common:common.close') : t('common:common.details')}
        </Button>
      }
    >
      <div className="row gap wrap small muted">
        <span>{fmtDateTime(incident.started_at)}</span>
        {incident.ended_at && <span>— {fmtDateTime(incident.ended_at)}</span>}
        <span>· {t('session.riskContribution')}: {incident.risk_contribution.toFixed(2)}</span>
        {incident.max_confidence !== null && <span>· conf {incident.max_confidence.toFixed(2)}</span>}
        {incident.mean_quality !== null && <span>· q {incident.mean_quality.toFixed(2)}</span>}
        <span>· {t('session.source')}: {incident.source}</span>
      </div>
      {incident.summary && <p className="small">{incident.summary}</p>}
      {incident.is_technical && <p className="small muted">{t('session.technicalIncident')}</p>}
      {expanded && (
        <div className="stack" style={{ marginTop: '0.75rem' }}>
          {factors.length > 0 && (
            <section>
              <h3 className="small">{t('session.factors')}</h3>
              <dl className="grid grid--3 small">
                {factors.map(([k, v]) => (
                  <div key={k}>
                    <dt className="muted">{eventLabel(t, k)}</dt>
                    <dd>{typeof v === 'number' ? v.toFixed(2) : typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          <ErrorAlert error={error} />
          {!detail && !error && <Spinner />}
          {detail && (
            <>
              <section>
                <h3 className="small">{t('session.events', { n: detail.events.length })}</h3>
                <ul className="small" style={{ margin: 0 }}>
                  {detail.events.map((ev) => (
                    <li key={ev.id}>
                      {fmtDateTime(ev.started_at)} · {eventLabel(t, ev.event_type)} · conf {ev.confidence.toFixed(2)} · q {ev.quality_score.toFixed(2)} {ev.detector && <span className="muted">· {ev.detector} {ev.model_version ?? ''}</span>}
                    </li>
                  ))}
                </ul>
              </section>
              <section>
                <h3 className="small">{t('session.evidence', { n: detail.media.length })}</h3>
                {incident.evidence_expected && detail.media.length === 0 && <p className="muted small">{t('session.evidencePending')}</p>}
                <p className="muted small">{t('session.evidenceAudited')}</p>
                <ul className="small" style={{ margin: 0 }}>
                  {detail.media.map((m) => (
                    <li key={m.id} className="row gap wrap">
                      <span>{t(`session.mediaKind.${m.media_kind}`, { defaultValue: m.media_kind })}</span>
                      <Badge tone={statusTone(m.status)}>{t(`common:status.${m.status}`, { defaultValue: m.status })}</Badge>
                      <span className="muted">
                        {m.duration_ms ? fmtDuration(m.duration_ms / 1000) : ''} {m.size_bytes ? `· ${(m.size_bytes / 1024).toFixed(0)} KB` : ''} {m.codec ? `· ${m.codec}` : ''} {m.sha256_verified && '· SHA-256 ✓'}
                      </span>
                      {m.status === 'UPLOADED' && (
                        <Button size="sm" loading={busy === m.id} onClick={() => view(m.id, m.content_type)}>
                          {t('session.viewClip')}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
                <ErrorAlert error={mediaError} onClose={() => setMediaError(null)} />
                {video && (
                  <div className="stack" style={{ marginTop: '0.5rem' }}>
                    {video.type?.startsWith('audio/') ? <audio controls src={video.url} style={{ width: '100%' }} /> : <video controls src={video.url} style={{ width: '100%', maxWidth: 720, background: 'var(--surface-inset)', borderRadius: 'var(--r-md)' }} />}
                    <Button size="sm" onClick={() => setVideo(null)}>
                      {t('common:common.close')}
                    </Button>
                  </div>
                )}
              </section>
              <section>
                <h3 className="small">{t('session.reviews', { n: detail.reviews.length })}</h3>
                {detail.reviews.length === 0 && <p className="muted small">{t('session.noReviews')}</p>}
                <ul className="small" style={{ margin: 0 }}>
                  {detail.reviews.map((r) => (
                    <li key={r.id}>
                      {fmtDateTime(r.created_at)} · <Badge tone={statusTone(r.decision)}>{t(`common:status.${r.decision}`, { defaultValue: r.decision })}</Badge> · {r.reviewer_role ?? ''} {short(r.reviewer_id)} {r.comment && <span>— {r.comment}</span>}
                    </li>
                  ))}
                </ul>
              </section>
            </>
          )}
          {canReview && (
            <section className="stack" aria-label={t('session.reviewForm')}>
              <h3 className="small">{t('session.reviewForm')}</h3>
              <div className="row gap wrap" style={{ alignItems: 'flex-end' }}>
                <Field label={t('session.decision')} htmlFor={`dec-${incident.id}`}>
                  <select id={`dec-${incident.id}`} value={decision} onChange={(e) => setDecision(e.target.value as ReviewDecision)} style={{ maxWidth: 220 }}>
                    {(['CONFIRMED', 'REJECTED', 'INCONCLUSIVE'] as const).map((d) => (
                      <option key={d} value={d}>
                        {t(`common:status.${d}`)}
                      </option>
                    ))}
                  </select>
                </Field>
                <div style={{ flex: 1, minWidth: 240 }}>
                  <Field label={t('session.comment')} htmlFor={`cmt-${incident.id}`}>
                    <input id={`cmt-${incident.id}`} value={comment} onChange={(e) => setComment(e.target.value)} maxLength={4000} />
                  </Field>
                </div>
                <Button variant="primary" icon="check" loading={busy === 'review'} onClick={review}>
                  {t('session.submitReview')}
                </Button>
                {has('incidents:escalate') && !incident.escalated && (
                  <Button icon="committee" loading={busy === 'escalate'} onClick={escalate}>
                    {t('session.escalate')}
                  </Button>
                )}
              </div>
              <p className="muted small">{t('session.decisionHint')}</p>
              <ErrorAlert error={actError} onClose={() => setActError(null)} />
            </section>
          )}
        </div>
      )}
    </Card>
  );
}
