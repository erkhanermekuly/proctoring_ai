/**
 * Карточка инцидента (ТЗ §8, §9, §15, §16): факторы, события, evidence, история review и решение человека.
 * Подтверждение/отклонение не изменяет исходную запись события — фиксируется отдельным review.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import './proctor.css';
import { proctorApi, type Incident, type IncidentDetail } from './api';
import { EvidenceModal } from './components';
import { useAuth } from '@/app/auth/store';
import { Badge, severityTone, statusTone } from '@/shared/ui/Badge';
import { Button } from '@/shared/ui/Button';
import { Alert } from '@/shared/ui/Alert';
import { Icon } from '@/shared/ui/Icon';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime, fmtDuration } from '@/shared/utils/format';
import { ApiError } from '@/shared/api/client';

const DECISIONS = ['CONFIRMED', 'REJECTED', 'INCONCLUSIVE'] as const;

export function IncidentCard({ incident, onChanged, compact }: { incident: Incident; onChanged?: (i: Incident) => void; compact?: boolean }) {
  const { t } = useTranslation(['proctor', 'common']);
  const has = useAuth((s) => s.has);
  const toast = useToast();
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [open, setOpen] = useState(false);
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [evidenceId, setEvidenceId] = useState<string | null>(null);
  const [escalateTo, setEscalateTo] = useState('committee');

  const decided = DECISIONS.includes(incident.status as (typeof DECISIONS)[number]);
  const canReview = has('incidents:review') && (incident.status === 'NEEDS_REVIEW' || incident.status === 'NEW' || incident.status === 'AUTO_GROUPED' || (decided && has('incidents:final')));
  const strip = incident.is_technical ? 'technical' : incident.severity;

  async function toggle() {
    if (!open && !detail) {
      try {
        setDetail(await proctorApi.incident(incident.id));
      } catch (e) {
        setError(e instanceof ApiError ? e.message : t('common:errors.generic'));
      }
    }
    setOpen((o) => !o);
  }

  async function review(decision: string) {
    setBusy(true);
    setError(null);
    try {
      const updated = await proctorApi.review(incident.id, { decision, comment: comment || undefined });
      onChanged?.(updated);
      setDetail(null);
      setComment('');
      toast.success(t('incident.reviewSaved'), t(`common:status.${decision}`, { defaultValue: decision }));
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : t('common:errors.generic');
      setError(msg);
      toast.error(t('incident.reviewFailed'), msg);
    } finally {
      setBusy(false);
    }
  }

  async function escalate() {
    setBusy(true);
    setError(null);
    try {
      onChanged?.(await proctorApi.escalate(incident.id, { to: escalateTo, comment: comment || undefined }));
      toast.success(t('card.escalated'));
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : t('common:errors.generic');
      setError(msg);
      toast.error(t('common:errors.generic'), msg);
    } finally {
      setBusy(false);
    }
  }

  const factors = incident.factors ?? {};
  const tone = incident.is_technical ? '' : incident.severity === 'high' ? 'card--danger' : incident.severity === 'medium' ? 'card--warning' : '';

  return (
    <div className={`card pr-incident ${tone}`}>
      <span className={`pr-incident__strip pr-incident__strip--${strip}`} aria-hidden="true" />
      <div className="card__head">
        <div className="row gap wrap">
          <Badge tone={severityTone(incident.severity, incident.is_technical)}>{incident.is_technical ? t('common:severity.technical') : t(`common:severity.${incident.severity}`)}</Badge>
          <strong>{t(`common:events.${incident.incident_type}`, { defaultValue: incident.incident_type })}</strong>
          <Badge tone={statusTone(incident.status)}>{t(`common:status.${incident.status}`, { defaultValue: incident.status })}</Badge>
          <Badge tone="neutral">{t(`incident.source.${incident.source}`, { defaultValue: incident.source })}</Badge>
          {incident.escalated && <Badge tone="warning">{t('incident.escalatedBadge')}</Badge>}
          {incident.escalated_to && <Badge tone="info">{t('card.escalateTo')}: {t(`card.${incident.escalated_to}`, { defaultValue: incident.escalated_to })}</Badge>}
          {decided && <Badge tone={incident.status === 'CONFIRMED' ? 'danger' : 'success'}>{t('incident.decidedBadge')}</Badge>}
          <span className="muted small">
            {fmtDateTime(incident.started_at)}
            {incident.ended_at ? ` · ${fmtDuration((Date.parse(incident.ended_at) - Date.parse(incident.started_at)) / 1000)}` : ''}
          </span>
        </div>
        <Button size="sm" icon={open ? 'chevron-left' : 'chevron-right'} onClick={toggle} aria-expanded={open}>
          {open ? t('common:common.close') : t('common:common.details')}
        </Button>
      </div>
      <div className="card__body">
        {incident.summary && <p className="small" style={{ marginTop: 0 }}>{incident.summary}</p>}
        {incident.is_technical && <p className="muted small">{t('incident.technical')}</p>}
        {incident.escalated && <Alert kind="warning" title={t('incident.escalated')} />}

        {!compact && (
          <div className="stack stack--tight">
            {factors.signals && factors.signals.length > 0 && (
              <div className="row gap wrap small">
                <span className="muted">{t('incident.factors')}:</span>
                {factors.signals.map((s) => (
                  <span key={s} className="chip">
                    {s}
                  </span>
                ))}
              </div>
            )}
            {factors.co_occurring_families && factors.co_occurring_families.length > 0 && (
              <div className="row gap wrap small">
                <span className="muted">{t('incident.coFamilies')}:</span>
                {factors.co_occurring_families.map((f) => (
                  <span key={f} className="chip">
                    {f}
                  </span>
                ))}
              </div>
            )}
            {incident.max_confidence !== null && (
              <div className="row gap wrap small muted">
                <span>
                  {t('incident.confidence')}: {Math.round((incident.max_confidence ?? 0) * 100)}%
                </span>
                <span>
                  {t('incident.quality')}: {Math.round((incident.mean_quality ?? 0) * 100)}%
                </span>
                <span>
                  {t('incident.contribution')}: {incident.risk_contribution.toFixed(2)}
                </span>
              </div>
            )}
          </div>
        )}

        {open && detail && (
          <div className="stack" style={{ marginTop: 'var(--s-3)' }}>
            <details open>
              <summary>
                {t('incident.events')} ({detail.events.length})
              </summary>
              <ul className="timeline">
                {detail.events.map((e) => (
                  <li key={e.id} className={e.is_technical ? 'technical' : e.severity}>
                    <span className="small">
                      {fmtDateTime(e.started_at)} — {t(`common:events.${e.event_type}`, { defaultValue: e.event_type })} · {e.detector ?? e.source} · {Math.round(e.confidence * 100)}% / q {Math.round(e.quality_score * 100)}%
                      {e.model_version ? ` · ${e.model_version}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </details>

            <details>
              <summary>
                {t('card.evidence')} ({detail.media.length})
              </summary>
              {detail.media.length === 0 && <p className="muted small">{incident.evidence_expected ? t('card.noEvidence') : '—'}</p>}
              <div className="pr-evidence">
                {detail.media.map((m) => (
                  <div key={m.id} className="pr-evidence__item">
                    <div className="row gap wrap small">
                      <Badge tone={statusTone(m.status)}>{m.media_kind}</Badge>
                      <Badge tone={m.sha256_verified ? 'success' : 'warning'}>{m.sha256_verified ? t('card.verified') : t('card.unverified')}</Badge>
                    </div>
                    <span className="muted small">
                      {fmtDuration((m.duration_ms ?? 0) / 1000)} · {m.codec ?? m.content_type ?? '—'}
                    </span>
                    {has('evidence:read') && (
                      <Button size="sm" icon="eye" onClick={() => setEvidenceId(m.id)}>
                        {t('card.play')}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </details>

            {detail.reviews.length > 0 && (
              <details>
                <summary>
                  {t('incident.reviews')} ({detail.reviews.length})
                </summary>
                <ul className="timeline">
                  {detail.reviews.map((r) => (
                    <li key={r.id}>
                      <span className="small">
                        {fmtDateTime(r.created_at)} — {t(`common:status.${r.decision}`, { defaultValue: r.decision })} ({r.reviewer_role ?? '—'}){r.comment ? ` — ${r.comment}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}

        {error && <Alert kind="error" title={error} onClose={() => setError(null)} />}

        {canReview && (
          <div className="stack" style={{ marginTop: 'var(--s-3)' }}>
            {decided && <p className="muted small">{t('incident.decided', { d: t(`common:status.${incident.status}`) })}</p>}
            <input value={comment} onChange={(e) => setComment(e.target.value)} placeholder={t('incident.comment')} aria-label={t('incident.comment')} />
            <div className="row gap wrap">
              <Button variant="success" size="sm" icon="check" loading={busy} onClick={() => review('CONFIRMED')}>
                {t('incident.confirm')}
              </Button>
              <Button variant="danger" size="sm" icon="close" loading={busy} onClick={() => review('REJECTED')}>
                {t('incident.reject')}
              </Button>
              <Button size="sm" icon="question" loading={busy} onClick={() => review('INCONCLUSIVE')}>
                {t('incident.inconclusive')}
              </Button>
              {has('incidents:escalate') && incident.status !== 'RESOLVED' && (
                <span className="row gap">
                  <select value={escalateTo} onChange={(e) => setEscalateTo(e.target.value)} aria-label={t('card.escalateTo')} style={{ width: 'auto', minHeight: 32 }}>
                    <option value="teacher">{t('card.teacher')}</option>
                    <option value="committee">{t('card.committee')}</option>
                  </select>
                  <Button size="sm" icon="send" onClick={escalate} loading={busy}>
                    {t('card.escalate')}
                  </Button>
                </span>
              )}
            </div>
          </div>
        )}

        {!canReview && decided && has('incidents:review') && !has('incidents:final') && (
          <p className="muted small">
            <Icon name="shield" size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />
            {t('incident.onlyCommittee')}
          </p>
        )}

        <p className="pr-incident__disclaimer">{t('common:risk.disclaimer')}</p>
      </div>
      <EvidenceModal mediaId={evidenceId} onClose={() => setEvidenceId(null)} />
    </div>
  );
}
