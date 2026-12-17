import { useTranslation } from "react-i18next";

import { formatNumber, formatPercent } from "../../lib/format";
import { trustBand } from "../../lib/risk";
import { Sparkline } from "./Sparkline";
import type { AnalyticsOverview } from "./types";

type Direction = "higherIsBetter" | "lowerIsBetter" | "neutral";

interface Delta {
  text: string;
  tone: "good" | "bad" | "neutral";
}

function delta(
  current: number | null,
  previous: number | null,
  direction: Direction,
  format: (value: number) => string,
  label: (value: string) => string,
): Delta | null {
  if (current === null || previous === null) return null;
  const difference = Math.round((current - previous) * 10) / 10;
  const sign = difference > 0 ? "+" : difference < 0 ? "−" : "±";
  const text = label(`${sign}${format(Math.abs(difference))}`);
  if (difference === 0 || direction === "neutral") return { text, tone: "neutral" };
  const better = direction === "higherIsBetter" ? difference > 0 : difference < 0;
  return { text, tone: better ? "good" : "bad" };
}

/** Four period KPIs: exams held, attempts, average trust index, confirmed violations per 100. */
export function KpiTiles({ data }: { data: AnalyticsOverview }) {
  const { t, i18n } = useTranslation();
  const number = (value: number) => formatNumber(value, i18n.language);
  const { totals, previous, weeks } = data;
  const hasPrevious = previous.attempts > 0;
  const vsPrevious = (value: string) => t("analytics.kpi.vsPrevious", { value });
  const trust = totals.trust_average;
  const tiles = [
    {
      key: "exams",
      label: t("analytics.kpi.exams"),
      value: number(totals.exams_held),
      spark: weeks.map((week) => week.exams_held),
      tone: "indigo" as const,
      note: hasPrevious ? delta(totals.exams_held, previous.exams_held, "neutral", number, vsPrevious) : null,
    },
    {
      key: "attempts",
      label: t("analytics.kpi.attempts"),
      value: number(totals.attempts),
      spark: weeks.map((week) => week.attempts),
      tone: "indigo" as const,
      note: totals.attempts
        ? {
            text: t("analytics.kpi.withoutTechnical", {
              value: formatPercent(totals.attempts_without_technical / totals.attempts, i18n.language),
            }),
            tone: "neutral" as const,
          }
        : null,
    },
    {
      key: "trust",
      label: t("analytics.kpi.trust"),
      value: trust === null ? t("risk.noData") : number(Math.round(trust)),
      band: trust === null ? null : trustBand(trust),
      spark: weeks.map((week) => week.trust_average),
      tone: "mint" as const,
      note: hasPrevious
        ? delta(trust, previous.trust_average, "higherIsBetter", (value) => number(Math.round(value)), vsPrevious)
        : null,
      extra: trust === null ? null : t("analytics.kpi.trustSample", { count: totals.trust_sample }),
    },
    {
      key: "violations",
      label: t("analytics.kpi.violations"),
      value: totals.violations_per_100 === null ? t("risk.noData") : number(Math.round(totals.violations_per_100 * 10) / 10),
      spark: weeks.map((week) => week.violations_per_100),
      tone: "red" as const,
      note: hasPrevious
        ? delta(totals.violations_per_100, previous.violations_per_100, "lowerIsBetter", number, vsPrevious)
        : null,
      extra: t("analytics.kpi.violationsCount", { count: totals.confirmed_violations }),
    },
  ];
  return (
    <ul className="analytics-kpis" aria-label={t("analytics.kpi.label")}>
      {tiles.map((tile) => (
        <li key={tile.key} className="analytics-kpi" data-testid={`analytics-kpi-${tile.key}`}>
          <span className="kpi-label">{tile.label}</span>
          <div className="analytics-kpi-row">
            <strong className="analytics-kpi-value">{tile.value}</strong>
            {"band" in tile && tile.band && (
              <span className={`badge risk-${tile.band}`}>{t(`risk.band.${tile.band}`)}</span>
            )}
            <Sparkline values={tile.spark} tone={tile.tone} />
          </div>
          {tile.note ? (
            <span className={`analytics-kpi-note tone-${tile.note.tone}`}>{tile.note.text}</span>
          ) : (
            <span className="analytics-kpi-note tone-muted">
              {tile.key === "attempts" ? t("analytics.kpi.noAttempts") : t("analytics.kpi.noPrevious")}
            </span>
          )}
          {"extra" in tile && tile.extra && <span className="analytics-kpi-extra">{tile.extra}</span>}
        </li>
      ))}
    </ul>
  );
}
