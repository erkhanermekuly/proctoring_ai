import { useTranslation } from "react-i18next";

import { trustBand, trustIndex } from "../../lib/risk";

const ARC = Math.PI * 80;

/** Полукруглая шкала индекса доверия (100 − риск): цвет уровня и слово рядом. */
export function TrustGauge({ riskScore }: { riskScore: number | null }) {
  const { t } = useTranslation();
  const trust = trustIndex(riskScore);
  const band = trustBand(trust);
  const filled = trust === null ? 0 : (trust / 100) * ARC;
  return (
    <section className="review-card review-gauge" aria-labelledby="review-trust-title">
      <h2 id="review-trust-title" className="review-card-label">
        {t("risk.trust")}
      </h2>
      <div className="gauge-figure">
        <svg width="180" height="102" viewBox="0 0 200 112" fill="none" aria-hidden="true">
          <path d="M20 100 A80 80 0 0 1 180 100" className="gauge-track" strokeWidth="16" strokeLinecap="round" />
          {trust !== null && trust > 0 && (
            <path
              d="M20 100 A80 80 0 0 1 180 100"
              className={`gauge-value gauge-${band}`}
              strokeWidth="16"
              strokeLinecap="round"
              strokeDasharray={`${filled} 400`}
            />
          )}
        </svg>
        <div className="gauge-number" aria-hidden="true">
          {trust ?? "—"}
        </div>
      </div>
      {trust === null ? (
        <span className="badge neutral">{t("risk.noData")}</span>
      ) : (
        <span className={`badge risk-${band}`}>{t(`risk.band.${band}`)}</span>
      )}
      <p className="sr-only">
        {trust === null ? t("risk.noData") : `${t("risk.trust")}: ${trust}, ${t(`risk.band.${band}`)} (${t(`risk.bandRange.${band}`)})`}
      </p>
      <small className="gauge-hint">{t("review.trust.hint")}</small>
    </section>
  );
}
