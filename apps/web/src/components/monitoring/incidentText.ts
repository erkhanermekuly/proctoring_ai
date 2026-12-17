import type { TFunction } from "i18next";

import type { Incident, IncidentEvent, RiskFactor } from "../../lib/types";

/** Название типа события на языке интерфейса (запасной вариант — сам код). */
export function eventTypeLabel(t: TFunction, eventType: string | null | undefined): string {
  if (!eventType) return t("common.unknown");
  return t(`proctoring.eventType.${eventType}`, { defaultValue: eventType });
}

/**
 * Заголовок инцидента: ручной — как его назвал проктор, автоматический — по типу самого
 * серьёзного события (серверный title — англоязычный запасной вариант).
 */
export function incidentTitle(t: TFunction, incident: Pick<Incident, "title" | "primary_event_type" | "kind">): string {
  if (incident.kind === "MANUAL" || incident.primary_event_type === "PROCTOR_MANUAL") return incident.title;
  return incident.primary_event_type ? eventTypeLabel(t, incident.primary_event_type) : incident.title;
}

export function factorLabel(t: TFunction, factor: RiskFactor): string {
  if (factor.carry_over) return t("monitoring.risk.carryOver");
  if (Array.isArray(factor.combination)) {
    return t("monitoring.risk.combination", {
      items: factor.combination.map((item) => eventTypeLabel(t, String(item))).join(" + "),
    });
  }
  return eventTypeLabel(t, typeof factor.event_type === "string" ? factor.event_type : null);
}

export function percent(value: number | null | undefined): number | null {
  return value === null || value === undefined ? null : Math.round(value * 100);
}

/** Краткая строка метрик события для ленты: уверенность и качество. */
export function eventMetrics(t: TFunction, event: Pick<IncidentEvent, "confidence" | "quality_score">): string {
  const parts: string[] = [];
  const confidence = percent(event.confidence);
  const quality = percent(event.quality_score);
  if (confidence !== null) parts.push(t("incidents.confidence", { value: confidence }));
  if (quality !== null) parts.push(t("incidents.quality", { value: quality }));
  return parts.join(" · ");
}

/** Коды причин завершения, которые ставит сервер (остальное — текст сотрудника). */
export const TERMINATION_REASON_CODES = ["OFFLINE_POLICY", "WINDOW_CLOSED"] as const;

/** Причина завершения на языке интерфейса: известный код переводится, текст проктора — как есть. */
export function terminationReasonText(t: TFunction, reason: string): string {
  const code = reason.trim();
  return (TERMINATION_REASON_CODES as readonly string[]).includes(code) ? t(`monitoring.terminationReasons.${code}`) : reason;
}
