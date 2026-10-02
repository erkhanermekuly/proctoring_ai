import { useTranslation } from "react-i18next";

import { trustBand, trustIndex } from "../../lib/risk";

/** Индекс доверия (100 − риск): число и уровень словом, без шкал и цветовой маркировки. */
export function TrustGauge({ riskScore }: { riskScore: number | null }) {
  const { t } = useTranslation();
  const trust = trustIndex(riskScore);
  const band = trustBand(trust);
  return (
    <section className="review-card review-gauge" aria-labelledby="review-trust-title">
      <h2 id="review-trust-title" className="review-card-label">
        {t("risk.trust")}
      </h2>
      <div className="gauge-number" aria-hidden="true">
        {trust ?? "—"}
      </div>
      <span className="gauge-band">{trust === null ? t("risk.noData") : t(`risk.band.${band}`)}</span>
      <p className="sr-only">
        {trust === null ? t("risk.noData") : `${t("risk.trust")}: ${trust}, ${t(`risk.band.${band}`)} (${t(`risk.bandRange.${band}`)})`}
      </p>
      <small className="gauge-hint">{t("review.trust.hint")}</small>
    </section>
  );
}
