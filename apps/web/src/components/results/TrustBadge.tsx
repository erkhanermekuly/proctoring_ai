import { useTranslation } from "react-i18next";

import { trustBand, trustIndex } from "../../lib/risk";

/** Trust index (100 − risk) of an attempt with its band word; no score — «no data». */
export function TrustBadge({ score }: { score: number | null | undefined }) {
  const { t } = useTranslation();
  const trust = trustIndex(score);
  if (trust === null) return <span className="muted">{t("risk.noData")}</span>;
  const band = trustBand(trust);
  return (
    <span className={`badge risk-${band}`} title={t("risk.trust")}>
      {trust} · {t(`risk.band.${band}`)}
    </span>
  );
}
