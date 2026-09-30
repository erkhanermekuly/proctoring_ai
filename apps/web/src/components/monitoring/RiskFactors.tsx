import { useTranslation } from "react-i18next";

import type { SessionRisk } from "../../lib/types";
import { eventTypeLabel, factorLabel } from "./incidentText";
import { RiskMeter } from "./RiskMeter";

interface RiskFactorsProps {
  risk: SessionRisk | null;
  loading: boolean;
}

/** Explainable risk: score, the contributing signals (sum = score) and technical events apart. */
export function RiskFactors({ risk, loading }: RiskFactorsProps) {
  const { t } = useTranslation();
  const profile = risk ? t(`policies.profiles.${risk.profile}`, { defaultValue: risk.profile }) : "";
  return (
    <section className="content-card factors" aria-labelledby="risk-factors-title">
      <h3 id="risk-factors-title">{t("monitoring.risk.title")}</h3>
      {loading && !risk && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {!loading && !risk && <p className="muted">{t("monitoring.risk.noData")}</p>}
      {risk && (
        <>
          <RiskMeter score={risk.score} size="large" />
          <p className="muted">{t("monitoring.risk.profile", { profile, version: risk.rule_version })}</p>
          <h4>{t("monitoring.risk.factors")}</h4>
          {risk.factors.length === 0 ? (
            <p className="empty">{t("monitoring.risk.noFactors")}</p>
          ) : (
            <ul className="factor-list">
              {risk.factors.map((factor, index) => (
                <li key={`${factorLabel(t, factor)}-${index}`} className="factor">
                  <span>{factorLabel(t, factor)}</span>
                  <b aria-label={t("monitoring.risk.contribution", { value: Math.round(Number(factor.contribution ?? 0) * 100) })}>
                    +{Math.round(Number(factor.contribution ?? 0) * 100)}
                  </b>
                </li>
              ))}
            </ul>
          )}
          <p className="muted small">{t("monitoring.risk.explain")}</p>
          {risk.technical_events.length > 0 && (
            <p className="technical">
              {t("monitoring.risk.technical", { list: risk.technical_events.map((item) => eventTypeLabel(t, item)).join(", ") })}
            </p>
          )}
        </>
      )}
    </section>
  );
}
