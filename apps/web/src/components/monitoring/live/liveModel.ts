/**
 * Модель экрана «Мониторинг (live)»: состояние попытки, группировка по учебным группам,
 * фильтры, сортировка и показатели (KPI). Всё считается из строк GET /exams/{id}/sessions —
 * никаких выдуманных чисел. Полоса риска — lib/risk.ts (индекс доверия = 100 − риск).
 */
import { riskBand, riskPercent, type RiskBand } from "../../../lib/risk";
import type { Incident } from "../../../lib/types";
import type { MonitorSession } from "../proctoringMode";

export interface LiveGroupRef {
  id: string;
  name: string;
}

/** Строка монитора с полями, которые сервер добавил для live-экрана. */
export interface LiveRow extends MonitorSession {
  groups?: LiveGroupRef[] | null;
  answered_count?: number | null;
  question_count?: number | null;
  last_event_type?: string | null;
  last_event_at?: string | null;
}

/**
 * online — идёт экзамен; offline — временно без связи (попытка идёт); waiting — ещё не начал
 * (проверки перед экзаменом); finished — попытка завершена или прекращена.
 */
export type LiveState = "online" | "offline" | "waiting" | "finished";

const ONLINE = new Set(["IN_PROGRESS", "SUBMITTING"]);
const WAITING = new Set(["CREATED", "SYSTEM_CHECK", "IDENTITY_CHECK", "READY"]);

export function liveState(row: Pick<MonitorSession, "status">): LiveState {
  const status = String(row.status);
  if (ONLINE.has(status)) return "online";
  if (status === "TEMP_OFFLINE") return "offline";
  if (WAITING.has(status)) return "waiting";
  return "finished";
}

/** Попытка идёт (в сети или временно без связи). */
export function isActive(row: Pick<MonitorSession, "status">): boolean {
  const state = liveState(row);
  return state === "online" || state === "offline";
}

export function rowBand(row: Pick<MonitorSession, "risk_score">): RiskBand {
  return riskBand(row.risk_score);
}

/** Есть ли сигнал риска выше «Нормы» (null — оценки ещё нет, это не проблема). */
export function isProblem(row: Pick<MonitorSession, "risk_score">): boolean {
  return rowBand(row) !== "ok";
}

export type LiveFilter = "all" | "problem" | "ok" | "away";
export const LIVE_FILTERS: readonly LiveFilter[] = ["all", "problem", "ok", "away"];

/**
 * «Все» — все попытки; «Проблемные» — полоса риска Внимание/Подозрение/Нарушение (в любом
 * состоянии); «В норме» — идущие попытки с полосой «Норма»; «Не в сети» — все, кто сейчас не
 * сдаёт экзамен онлайн (временно без связи, ещё не начал, завершил).
 */
export function matchesFilter(row: LiveRow, filter: LiveFilter): boolean {
  switch (filter) {
    case "problem":
      return isProblem(row);
    case "ok":
      return isActive(row) && !isProblem(row);
    case "away":
      return liveState(row) !== "online";
    default:
      return true;
  }
}

export function filterCounts(rows: readonly LiveRow[]): Record<LiveFilter, number> {
  const counts: Record<LiveFilter, number> = { all: 0, problem: 0, ok: 0, away: 0 };
  for (const row of rows) for (const filter of LIVE_FILTERS) if (matchesFilter(row, filter)) counts[filter] += 1;
  return counts;
}

export function matchesSearch(row: Pick<MonitorSession, "student_name">, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return row.student_name.toLocaleLowerCase().includes(needle);
}

export interface LiveKpis {
  total: number;
  online: number;
  active: number;
  ok: number;
  attention: number;
  suspicion: number;
  violation: number;
  openIncidents: number;
}

/**
 * Показатели по идущим попыткам: «В норме» + «Под вниманием» (Внимание и Подозрение) +
 * «Нарушения» (полоса Нарушение) = число идущих попыток. Открытые инциденты — сумма по всем
 * попыткам экзамена (ждут решения человека).
 */
export function computeKpis(rows: readonly LiveRow[]): LiveKpis {
  const kpis: LiveKpis = { total: rows.length, online: 0, active: 0, ok: 0, attention: 0, suspicion: 0, violation: 0, openIncidents: 0 };
  for (const row of rows) {
    kpis.openIncidents += row.open_incidents ?? 0;
    if (liveState(row) === "online") kpis.online += 1;
    if (!isActive(row)) continue;
    kpis.active += 1;
    const band = rowBand(row);
    if (band === "ok") kpis.ok += 1;
    else if (band === "vio") kpis.violation += 1;
    else {
      kpis.attention += 1;
      if (band === "sus") kpis.suspicion += 1;
    }
  }
  return kpis;
}

const BAND_RANK: Record<RiskBand, number> = { vio: 3, sus: 2, att: 1, ok: 0 };
const STATE_RANK: Record<LiveState, number> = { online: 0, offline: 0, waiting: 1, finished: 2 };

/** «Сначала проблемные»: полоса риска, затем идущие попытки, риск, открытые инциденты, ФИО. */
export function sortRows(rows: readonly LiveRow[], problemsFirst: boolean, locale: string): LiveRow[] {
  const byName = (left: LiveRow, right: LiveRow) => left.student_name.localeCompare(right.student_name, locale);
  if (!problemsFirst) return [...rows].sort(byName);
  return [...rows].sort(
    (left, right) =>
      BAND_RANK[rowBand(right)] - BAND_RANK[rowBand(left)] ||
      STATE_RANK[liveState(left)] - STATE_RANK[liveState(right)] ||
      (riskPercent(right.risk_score) ?? -1) - (riskPercent(left.risk_score) ?? -1) ||
      (right.open_incidents ?? 0) - (left.open_incidents ?? 0) ||
      byName(left, right),
  );
}

export interface LiveGroup {
  /** id группы; null — «Без группы». */
  id: string | null;
  name: string;
  rows: LiveRow[];
}

/**
 * Одна секция на учебную группу (по имени), студенты без группы — в последней секции.
 * Студент из нескольких групп показывается только в первой группе своей строки.
 */
export function groupRows(rows: readonly LiveRow[], locale: string): LiveGroup[] {
  const groups = new Map<string, LiveGroup>();
  const ungrouped: LiveRow[] = [];
  for (const row of rows) {
    const first = row.groups?.[0];
    if (!first) {
      ungrouped.push(row);
      continue;
    }
    const group = groups.get(first.id) ?? { id: first.id, name: first.name, rows: [] };
    group.rows.push(row);
    groups.set(first.id, group);
  }
  const sorted = [...groups.values()].sort((left, right) => left.name.localeCompare(right.name, locale, { numeric: true }));
  if (ungrouped.length > 0) sorted.push({ id: null, name: "", rows: ungrouped });
  return sorted;
}

/** Все группы экзамена (по всем группам каждой строки) — для подзаголовка. */
export function examGroupNames(rows: readonly LiveRow[], locale: string): string[] {
  const names = new Set<string>();
  for (const row of rows) for (const group of row.groups ?? []) names.add(group.name);
  return [...names].sort((left, right) => left.localeCompare(right, locale, { numeric: true }));
}

/** Уверенность модели по главному событию инцидента (или максимальная), null — не указана. */
export function incidentConfidence(incident: Pick<Incident, "events" | "primary_event_type">): number | null {
  const events = incident.events ?? [];
  const primary = events.filter((event) => event.event_type === incident.primary_event_type && event.confidence !== null);
  const pool = primary.length > 0 ? primary : events.filter((event) => event.confidence !== null);
  if (pool.length === 0) return null;
  return Math.max(...pool.map((event) => event.confidence as number));
}

/** Длительность в целых минутах/часах для подзаголовка («идёт 42 мин»). */
export function splitDuration(ms: number): { hours: number; minutes: number } {
  const total = Math.max(0, Math.floor(ms / 60_000));
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}
