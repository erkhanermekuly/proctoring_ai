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

const SEVERITY_ORDER = ["critical", "high", "medium", "low", "info"];

export interface OtherEvents {
  type: string;
  label: string;
  /** Начало каждого события по времени. */
  startedAt: string[];
}

/**
 * Остальные события инцидента. Сервер склеивает события рядом по времени, а заголовок берёт
 * у одного: без этого списка посторонний голос не виден за «другим человеком в кадре».
 */
export function otherEvents(t: TFunction, incident: Pick<Incident, "events" | "primary_event_type" | "kind">): OtherEvents[] {
  if (incident.kind === "MANUAL") return [];
  const groups = new Map<string, { rank: number; startedAt: string[] }>();
  for (const event of incident.events ?? []) {
    if (event.event_type === incident.primary_event_type) continue;
    const position = SEVERITY_ORDER.indexOf(event.severity.toLowerCase());
    const rank = position < 0 ? SEVERITY_ORDER.length : position;
    const group = groups.get(event.event_type) ?? { rank, startedAt: [] };
    group.rank = Math.min(group.rank, rank);
    group.startedAt.push(event.started_at);
    groups.set(event.event_type, group);
  }
  return [...groups]
    .map(([type, group]) => ({ type, rank: group.rank, label: eventTypeLabel(t, type), startedAt: group.startedAt.sort((a, b) => Date.parse(a) - Date.parse(b)) }))
    .sort((a, b) => a.rank - b.rank || Date.parse(a.startedAt[0]) - Date.parse(b.startedAt[0]))
    .map(({ type, label, startedAt }) => ({ type, label, startedAt }));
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
