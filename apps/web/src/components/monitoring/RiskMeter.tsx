import { useTranslation } from "react-i18next";

import { riskLevel, riskPercent } from "../../lib/risk";

interface RiskMeterProps {
  /** Score as a fraction (0–1) or already in percent (0–100); null — «нет данных». */
  score: number | null | undefined;
  size?: "small" | "large";
}

const ICONS = { low: "○", medium: "▲", high: "■" } as const;

/** Risk shown as a meter with a text label — never colour alone; null is «no data», not 0. */
export function RiskMeter({ score, size = "small" }: RiskMeterProps) {
  const { t } = useTranslation();
  const percent = riskPercent(score);
  if (percent === null) return <span className="muted risk-none">{t("monitoring.risk.noData")}</span>;
  const level = riskLevel(percent);
  const levelText = t(`monitoring.risk.${level}`);
  return (
    <div
      className={`risk-meter ${level} ${size}`}
      role="meter"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={t("monitoring.risk.meter", { score: percent, level: levelText })}
      aria-label={t("monitoring.colRisk")}
    >
      <span className="risk-track" aria-hidden="true">
        <span className="risk-fill" style={{ width: `${percent}%` }} />
      </span>
      <span className="risk-text">
        <span aria-hidden="true">{ICONS[level]}</span> {percent}/100 · {levelText}
      </span>
    </div>
  );
}
