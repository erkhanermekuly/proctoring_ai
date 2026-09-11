/**
 * Объяснение risk score (ТЗ §15, §27): contributing signals, сочетания, технические и неподтверждённые сигналы,
 * версии профиля/правил, дисклеймер. Используется преподавателем и проктором.
 */
import { useTranslation } from 'react-i18next';
import './sharedLocales';
import { RiskMeter } from './RiskMeter';
import { Alert } from './Alert';
import { Badge } from './Badge';
import { fmtDateTime } from '@/shared/utils/format';

export interface RiskFactorData { signal: string; s: number; q: number; w: number; contribution: number; event_ids?: string[] }
export interface SessionRiskData { session_id: string; score: number; peak_score: number; level: string; academic_score: number; technical_score: number; top_factors: unknown[] | null; incident_counts: Record<string, unknown> | null; confirmed_incidents: number; rejected_incidents: number; profile_version: string | null; rule_version: string | null; updated_at: string }
export interface RiskExplanationData {
  session_id: string; session_status: string; risk: SessionRiskData | null; evaluated_at: string; reference: string; score: number; raw_score: number; level: string; academic_score: number; technical_score: number;
  contributions: RiskFactorData[]; interactions: Record<string, unknown>[]; technical: RiskFactorData[]; unconfirmed: RiskFactorData[]; profile: Record<string, unknown>; excluded_incidents: number; evidence_trigger: boolean;
}

const ALIAS: Record<string, string> = { PHONE: 'PHONE_DETECTED', BOOK_PAPER: 'BOOK_PAPER_DETECTED', SECOND_DEVICE: 'SECOND_DEVICE_DETECTED', HEADPHONES: 'HEADPHONES_DETECTED' };
/** Человекочитаемое имя сигнала по каталогу событий (ТЗ §34). */
export function signalLabel(t: (k: string, o?: Record<string, unknown>) => string, signal: string): string {
  const key = signal.toUpperCase();
  return t(`common:events.${ALIAS[key] ?? key}`, { defaultValue: signal });
}

const f2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : '—');

function FactorTable({ rows, caption }: { rows: RiskFactorData[]; caption: string }) {
  const { t } = useTranslation(['shared', 'common']);
  if (rows.length === 0) return <p className="muted small">{t('common:risk.noSignals')}</p>;
  return (
    <div className="table-wrap">
      <table className="table small">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{t('riskx.signal')}</th>
            <th scope="col" style={{ textAlign: 'right' }}>{t('riskx.s')}</th>
            <th scope="col" style={{ textAlign: 'right' }}>{t('riskx.q')}</th>
            <th scope="col" style={{ textAlign: 'right' }}>{t('riskx.w')}</th>
            <th scope="col" style={{ textAlign: 'right' }}>{t('riskx.contribution')}</th>
            <th scope="col" style={{ textAlign: 'right' }}>{t('riskx.events')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.signal}>
              <td>{signalLabel(t, r.signal)}</td>
              <td style={{ textAlign: 'right' }}>{f2(r.s)}</td>
              <td style={{ textAlign: 'right' }}>{f2(r.q)}</td>
              <td style={{ textAlign: 'right' }}>{f2(r.w)}</td>
              <td style={{ textAlign: 'right' }}>
                <strong>{f2(r.contribution)}</strong>
              </td>
              <td style={{ textAlign: 'right' }}>{r.event_ids?.length ?? 0}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function interactionText(t: (k: string, o?: Record<string, unknown>) => string, it: Record<string, unknown>): string {
  const signals = (it.signals ?? it.pair ?? [it.a, it.b].filter(Boolean)) as unknown;
  const names = Array.isArray(signals) ? signals.map((s) => signalLabel(t, String(s))).join(' + ') : String(it.signal ?? '');
  return names;
}

export function RiskExplanation({ data, compact }: { data: RiskExplanationData; compact?: boolean }) {
  const { t } = useTranslation(['shared', 'common']);
  const profileName = String(data.profile?.name ?? data.profile?.kind ?? data.risk?.profile_version ?? '—');
  const profileVersion = String(data.profile?.version ?? data.risk?.profile_version ?? '—');
  const ruleVersion = String(data.profile?.rule_version ?? data.risk?.rule_version ?? '—');
  return (
    <div className="stack" aria-label={t('common:risk.explain')}>
      <RiskMeter score={data.score} level={data.level} technical={data.technical_score} />
      <dl className="grid grid--3 small">
        <div>
          <dt className="muted">{t('common:risk.academic')}</dt>
          <dd>{Math.round(data.academic_score * 100)}%</dd>
        </div>
        <div>
          <dt className="muted">{t('common:risk.technical')}</dt>
          <dd>{Math.round(data.technical_score * 100)}%</dd>
        </div>
        <div>
          <dt className="muted">{t('riskx.raw')}</dt>
          <dd>{Math.round(data.raw_score * 100)}%</dd>
        </div>
        {data.risk && (
          <div>
            <dt className="muted">{t('riskx.peak')}</dt>
            <dd>{Math.round(data.risk.peak_score * 100)}%</dd>
          </div>
        )}
        <div>
          <dt className="muted">{t('riskx.reference')}</dt>
          <dd>
            {data.reference === 'peak' ? t('riskx.referencePeak') : t('riskx.referenceNow')} · {fmtDateTime(data.evaluated_at)}
          </dd>
        </div>
        <div>
          <dt className="muted">{t('common:risk.profile')}</dt>
          <dd>
            {profileName} <span className="muted">v{profileVersion}</span> · {t('common:risk.rules')}: {ruleVersion}
          </dd>
        </div>
      </dl>
      {data.evidence_trigger && <Badge tone="info">{t('riskx.evidenceTrigger')}</Badge>}
      <section>
        <h3 className="small">{t('common:risk.factors')}</h3>
        <FactorTable rows={data.contributions} caption={t('common:risk.factors')} />
      </section>
      {!compact && (
        <>
          <section>
            <h3 className="small">{t('common:risk.interactions')}</h3>
            {data.interactions.length === 0 ? (
              <p className="muted small">{t('riskx.noInteractions')}</p>
            ) : (
              <ul className="small">
                {data.interactions.map((it, i) => (
                  <li key={i}>
                    {interactionText(t, it)}
                    {it.gamma !== undefined && ` · ${t('riskx.gamma')} ${f2(Number(it.gamma))}`}
                    {it.contribution !== undefined && ` · ${t('riskx.contribution')} ${f2(Number(it.contribution))}`}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <h3 className="small">{t('common:risk.technical')}</h3>
            <p className="muted small">{t('riskx.qualityNote')}</p>
            <FactorTable rows={data.technical} caption={t('common:risk.technical')} />
          </section>
          <section>
            <h3 className="small">{t('common:risk.unconfirmed')}</h3>
            <FactorTable rows={data.unconfirmed} caption={t('common:risk.unconfirmed')} />
          </section>
          {data.excluded_incidents > 0 && <p className="muted small">{t('riskx.excluded', { n: data.excluded_incidents })}</p>}
        </>
      )}
      <Alert kind="info">{t('common:risk.disclaimer')}</Alert>
    </div>
  );
}
