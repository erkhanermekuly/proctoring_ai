/** Normalises an API risk score (fraction 0–1 or percent 0–100) to an integer percent. */
export function riskPercent(score: number | null | undefined): number | null {
  if (score === null || score === undefined || Number.isNaN(score)) return null;
  const percent = score <= 1 ? score * 100 : score;
  return Math.max(0, Math.min(100, Math.round(percent)));
}

export type RiskLevel = "low" | "medium" | "high";

export function riskLevel(percent: number): RiskLevel {
  return percent > 65 ? "high" : percent > 30 ? "medium" : "low";
}

/**
 * Design system «Proctoring AI»: the trust index is the inverse of the risk score (100 − risk)
 * and falls into four bands, always shown with colour AND word:
 * 85–100 «ok» (Норма), 70–84 «att» (Внимание), 50–69 «sus» (Подозрение), 0–49 «vio» (Нарушение).
 * CSS: `.risk-<band>` / `.badge.risk-<band>`; labels: `risk.band.<band>`, `risk.bandRange.<band>`.
 */
export type RiskBand = "ok" | "att" | "sus" | "vio";

export const RISK_BANDS: readonly RiskBand[] = ["ok", "att", "sus", "vio"];

export function trustIndex(score: number | null | undefined): number | null {
  const percent = riskPercent(score);
  return percent === null ? null : 100 - percent;
}

export function trustBand(trust: number | null): RiskBand {
  if (trust === null) return "ok";
  if (trust >= 85) return "ok";
  if (trust >= 70) return "att";
  if (trust >= 50) return "sus";
  return "vio";
}

/** Band of an API risk score (null — no data yet, shown as «ok»). */
export function riskBand(score: number | null | undefined): RiskBand {
  return trustBand(trustIndex(score));
}
