/**
 * Объяснимость risk score для проктора (ТЗ §15, §27): доля каждого сигнала в итоговой оценке,
 * отдельные блоки технических и неподтверждённых сигналов, версии профиля и правил.
 * Риск — вспомогательная оценка: единичный сигнал не является доказанным нарушением.
 */
import { useTranslation } from 'react-i18next';
import './proctor.css';
import type { RiskExplanation } from './api';
import { RiskMeter } from '@/shared/ui/RiskMeter';
import { signalLabel } from '@/shared/ui/RiskExplanation';

/** Значения из API могут отсутствовать для части сигналов — считаем их нулевыми. */
const num = (v: number | null | undefined): number => (Number.isFinite(v) ? (v as number) : 0);

interface BarRow {
  key: string;
  name: string;
  value: number;
  detail: string;
  kind: 'signal' | 'interaction' | 'technical' | 'unconfirmed';
}

function Bars({ rows, max, caption, unit }: { rows: BarRow[]; max: number; caption: string; unit: (r: BarRow) => string }) {
  const { t } = useTranslation(['proctor', 'common']);
  if (rows.length === 0) return <p className="muted small">{t('common:risk.noSignals')}</p>;
  return (
    <div className="pr-bars" role="list" aria-label={caption}>
      {rows.map((r) => (
        <div key={r.key} className={`pr-bars__row pr-bars__row--${r.kind}`} role="listitem">
          <span className="pr-bars__name" title={r.detail}>
            {r.name}
          </span>
          <span className="pr-bars__track" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(max > 0 ? (r.value / max) * 100 : 0)} aria-label={`${r.name}: ${unit(r)}`}>
            <span className="pr-bars__fill" style={{ width: `${max > 0 ? Math.max(2, (r.value / max) * 100) : 0}%` }} />
          </span>
          <span className="pr-bars__value">{unit(r)}</span>
        </div>
      ))}
    </div>
  );
}

export function RiskPanel({ r }: { r: RiskExplanation }) {
  const { t } = useTranslation(['proctor', 'common']);

  const academic: BarRow[] = [
    ...r.contributions.map((c) => ({
      key: `s-${c.signal}`,
      name: signalLabel(t, c.signal),
      value: Math.max(0, num(c.contribution)),
      detail: `s=${num(c.s).toFixed(2)} · q=${num(c.q).toFixed(2)} · w=${num(c.w).toFixed(2)}`,
      kind: 'signal' as const,
    })),
    ...r.interactions.map((i) => ({
      key: `i-${i.signals.join('+')}`,
      name: i.signals.map((s) => signalLabel(t, s)).join(' × '),
      value: Math.max(0, num(i.contribution)),
      detail: `γ=${num(i.gamma).toFixed(2)}`,
      kind: 'interaction' as const,
    })),
  ].sort((a, b) => b.value - a.value);

  const technical: BarRow[] = r.technical
    .map((c) => ({ key: `t-${c.signal}`, name: signalLabel(t, c.signal), value: Math.max(0, num(c.contribution)), detail: '', kind: 'technical' as const }))
    .sort((a, b) => b.value - a.value);

  const unconfirmed: BarRow[] = r.unconfirmed
    .map((c) => ({ key: `u-${c.signal}`, name: signalLabel(t, c.signal), value: Math.max(0, num(c.s)), detail: `q=${num(c.q).toFixed(2)}`, kind: 'unconfirmed' as const }))
    .sort((a, b) => b.value - a.value);

  const academicSum = academic.reduce((s, x) => s + x.value, 0);
  const maxAcademic = Math.max(...academic.map((x) => x.value), 0.0001);
  const maxTechnical = Math.max(...technical.map((x) => x.value), 0.0001);
  const share = (v: number) => (academicSum > 0 ? `${Math.round((v / academicSum) * 100)}%` : '—');

  return (
    <div className="stack" aria-label={t('common:risk.explain')}>
      <RiskMeter score={r.score} level={r.level} technical={r.technical_score} />
      <div className="grid grid--3 small">
        <div>
          <div className="muted">{t('common:risk.academic')}</div>
          <strong>{Math.round(r.academic_score * 100)}%</strong>
        </div>
        <div>
          <div className="muted">{t('common:risk.technical')}</div>
          <strong>{Math.round(r.technical_score * 100)}%</strong>
        </div>
        <div>
          <div className="muted">{t('risk.reference')}</div>
          <strong>{r.reference === 'peak' ? t('risk.referencePeak') : t('risk.referenceNow')}</strong>
        </div>
      </div>

      <section>
        <h3 className="small">{t('common:risk.factors')}</h3>
        <p className="muted small" style={{ margin: '0 0 var(--s-2)' }}>{t('risk.shareHint')}</p>
        <Bars rows={academic} max={maxAcademic} caption={t('common:risk.factors')} unit={(x) => `${x.value.toFixed(3)} · ${share(x.value)}`} />
      </section>

      <section>
        <h3 className="small">{t('common:risk.technical')}</h3>
        <p className="muted small" style={{ margin: '0 0 var(--s-2)' }}>{t('risk.technicalHint')}</p>
        <Bars rows={technical} max={maxTechnical} caption={t('common:risk.technical')} unit={(x) => x.value.toFixed(3)} />
      </section>

      <section>
        <h3 className="small">{t('common:risk.unconfirmed')}</h3>
        <p className="muted small" style={{ margin: '0 0 var(--s-2)' }}>{t('risk.unconfirmedHint')}</p>
        <Bars rows={unconfirmed} max={1} caption={t('common:risk.unconfirmed')} unit={(x) => x.value.toFixed(2)} />
      </section>

      <p className="muted small" style={{ margin: 0 }}>
        {t('common:risk.profile')}: {r.profile?.name ?? '—'} v{r.profile?.version ?? '—'} · {t('common:risk.rules')}: {r.profile?.rule_version ?? '—'}
        {r.excluded_incidents > 0 ? ` · ${t('risk.excluded', { n: r.excluded_incidents })}` : ''}
      </p>
      <p className="muted small" style={{ margin: 0 }}>{t('common:risk.disclaimer')}</p>
    </div>
  );
}
