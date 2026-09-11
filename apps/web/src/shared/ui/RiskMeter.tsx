import { useTranslation } from 'react-i18next';

/** Индикатор risk score с объяснением (ТЗ §27: проктор видит объяснение). */
export function RiskMeter({ score, level, technical, compact }: { score: number; level: string; technical?: number; compact?: boolean }) {
  const { t } = useTranslation();
  const pct = Math.round(Math.max(0, Math.min(1, score)) * 100);
  return (
    <div className={`risk-meter risk-meter--${level} ${compact ? 'risk-meter--compact' : ''}`} title={t('risk.disclaimer')}>
      <div className="risk-meter__bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={t('risk.score')}>
        <div className="risk-meter__fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="risk-meter__label">
        <strong>{pct}%</strong> <span className="muted">{t(`risk.${level}`)}</span>
        {technical !== undefined && technical > 0 && <span className="badge badge--technical">{t('risk.technical')}: {Math.round(technical * 100)}%</span>}
      </div>
    </div>
  );
}
