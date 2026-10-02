/**
 * Чистые функции экрана «Разбор сессий»: дорожки шкалы, положение меток во времени, уровни
 * серьёзности, состояние решения и автоматическое резюме. Всё считается из данных API.
 */
import type { TFunction } from "i18next";

import type { Evidence, Incident } from "../../lib/types";
import type { SessionEvent } from "../../lib/types/proctoring";
import { parseServerDate } from "../../lib/time";
import { incidentTitle } from "../monitoring/incidentText";
import type { ReviewCounts } from "./reviewApi";

export type Lane = "video" | "audio" | "screen" | "proctor";
export const BASE_LANES: readonly Lane[] = ["video", "audio", "screen"];

const LANE_OF: Record<string, Lane> = {
  FACE_MISSING: "video",
  MULTIPLE_FACES: "video",
  HEAD_AWAY: "video",
  PHONE_DETECTED: "video",
  BOOK_PAPER_DETECTED: "video",
  CAMERA_LOST: "video",
  VOICE_ACTIVITY: "audio",
  MULTIPLE_SPEAKERS: "audio",
  MIC_LOST: "audio",
  TAB_HIDDEN: "screen",
  WINDOW_BLUR: "screen",
  FULLSCREEN_EXIT: "screen",
  SCREEN_SHARE_STOP: "screen",
  SCREEN_TRACK_ENDED: "screen",
  COPY_PASTE: "screen",
  NETWORK_LOST: "screen",
  PROCTOR_MANUAL: "proctor",
};

/** Дорожка шкалы по типу события: камера, звук, экран и браузер, отметки проктора. */
export function laneOf(eventType: string | null | undefined): Lane {
  return (eventType && LANE_OF[eventType]) || "screen";
}

/** Цвет метки: high — «Нарушение», medium — «Подозрение», low — «Внимание», technical — серый. */
export type MarkTone = "vio" | "sus" | "att" | "tech";

export function severityTone(severity: string | null | undefined): MarkTone {
  switch ((severity ?? "").toLowerCase()) {
    case "high":
      return "vio";
    case "medium":
      return "sus";
    case "low":
      return "att";
    default:
      return "tech";
  }
}

const SEVERITY_RANK: Record<string, number> = { technical: 0, low: 1, medium: 2, high: 3 };

export function severityRank(severity: string | null | undefined): number {
  return SEVERITY_RANK[(severity ?? "").toLowerCase()] ?? 0;
}

export function isTechnicalIncident(incident: Pick<Incident, "kind" | "severity">): boolean {
  return incident.kind === "TECHNICAL" || (incident.severity ?? "").toLowerCase() === "technical";
}

export type IncidentState = "pending" | "confirmed" | "rejected" | "inconclusive" | "appealed" | "resolved" | "technical";

export function incidentState(incident: Pick<Incident, "kind" | "severity" | "status">): IncidentState {
  if (isTechnicalIncident(incident)) return "technical";
  switch (incident.status) {
    case "CONFIRMED":
      return "confirmed";
    case "REJECTED":
      return "rejected";
    case "INCONCLUSIVE":
      return "inconclusive";
    case "APPEALED":
      return "appealed";
    case "RESOLVED":
      return "resolved";
    default:
      return "pending";
  }
}

/** Класс бейджа из base.css для состояния решения (цвет всегда вместе со словом). */
export const STATE_BADGE: Record<IncidentState, string> = {
  pending: "warning",
  confirmed: "danger",
  rejected: "success",
  inconclusive: "suspicion",
  appealed: "info",
  resolved: "neutral",
  technical: "neutral",
};

/** Ждёт решения человека: NEEDS_REVIEW и пересматриваемое INCONCLUSIVE. */
export function awaitsDecision(incident: Pick<Incident, "kind" | "severity" | "status" | "reviewable">): boolean {
  if (typeof incident.reviewable === "boolean") return incident.reviewable;
  const state = incidentState(incident);
  return state === "pending" || state === "inconclusive";
}

export function toMillis(value: string | null | undefined): number | null {
  if (!value) return null;
  const millis = parseServerDate(value);
  return Number.isNaN(millis) ? null : millis;
}

export interface TimeRange {
  /** Начало попытки — ноль шкалы «от начала». */
  origin: number;
  from: number;
  to: number;
}

const MIN_SPAN_MS = 60_000;

/**
 * Окно шкалы: от начала попытки (или первого события, если оно раньше) до сдачи, а для идущей
 * попытки — до текущего момента; события за пределами окна его расширяют.
 */
export function timelineRange(
  session: { started_at: string | null; submitted_at: string | null },
  moments: readonly (string | null | undefined)[],
  now: number,
): TimeRange | null {
  const times = moments.map(toMillis).filter((value): value is number => value !== null);
  const started = toMillis(session.started_at);
  const origin = started ?? (times.length ? Math.min(...times) : null);
  if (origin === null) return null;
  const end = toMillis(session.submitted_at) ?? Math.max(now, origin);
  const from = Math.min(origin, ...times);
  const to = Math.max(end, ...times, from + MIN_SPAN_MS);
  return { origin, from, to };
}

/** Положение момента на шкале в процентах (0–100). */
export function positionOf(millis: number, range: TimeRange): number {
  const span = range.to - range.from;
  if (span <= 0) return 0;
  return Math.max(0, Math.min(100, ((millis - range.from) / span) * 100));
}

/** «ЧЧ:ММ:СС» от начала попытки; до начала — со знаком минус. */
export function formatOffset(millis: number, origin: number): string {
  const delta = Math.round((millis - origin) / 1000);
  const total = Math.abs(delta);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const text = [hours, minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":");
  return delta < 0 ? `−${text}` : text;
}

/** Подписи оси: 5 равных делений; при длине шкалы от часа — «ЧЧ:ММ», короче — «ММ:СС». */
export function axisTicks(range: TimeRange, count = 5): { left: number; label: string }[] {
  const span = range.to - range.from;
  const long = span >= 3_600_000;
  return Array.from({ length: count }, (_, index) => {
    const millis = range.from + (span * index) / (count - 1);
    const full = formatOffset(millis, range.origin);
    const negative = full.startsWith("−");
    const body = negative ? full.slice(1) : full;
    const label = long ? body.slice(0, 5) : body.slice(3);
    return { left: (index / (count - 1)) * 100, label: negative ? `−${label}` : label };
  });
}

/** Максимальная уверенность ИИ среди событий инцидента (0–1) или null. */
export function incidentConfidence(incident: Pick<Incident, "events">): number | null {
  const values = incident.events.map((event) => event.confidence).filter((value): value is number => typeof value === "number");
  return values.length ? Math.max(...values) : null;
}

/** Сначала самое серьёзное из ждущих решения, иначе самое серьёзное вообще (при равенстве — раньше). */
export function defaultIncident(incidents: readonly Incident[]): Incident | null {
  const academic = incidents.filter((item) => !isTechnicalIncident(item));
  const pool = academic.filter(awaitsDecision);
  const candidates = pool.length ? pool : academic.length ? academic : [...incidents];
  if (!candidates.length) return null;
  return [...candidates].sort(
    (left, right) =>
      severityRank(right.severity) - severityRank(left.severity) ||
      (toMillis(left.started_at) ?? 0) - (toMillis(right.started_at) ?? 0),
  )[0];
}

/** Записи инцидента: по ссылке на событие-триггер или по пересечению во времени. */
export function clipsOf(incident: Pick<Incident, "events" | "started_at" | "ended_at">, evidence: readonly Evidence[]): Evidence[] {
  const ids = new Set(incident.events.map((event) => event.id));
  const start = toMillis(incident.started_at) ?? 0;
  const end = toMillis(incident.ended_at) ?? start;
  return evidence.filter((clip) => {
    if (clip.status === "DELETED") return false;
    if (clip.trigger_event_ids?.some((id) => ids.has(id))) return true;
    const clipStart = toMillis(clip.started_at);
    const clipEnd = toMillis(clip.ended_at);
    return clipStart !== null && clipEnd !== null && clipStart <= end && clipEnd >= start;
  });
}

export interface TimelineMark {
  id: string;
  lane: Lane;
  incidentId: string | null;
  left: number;
  width: number;
  tone: MarkTone;
  title: string;
  time: string;
  startedAt: number;
}

/** Метки событий на дорожках (ширина — длительность события, не меньше минимальной). */
export function timelineMarks(t: TFunction, events: readonly SessionEvent[], range: TimeRange): TimelineMark[] {
  return events
    .map((event) => {
      const start = toMillis(event.started_at) ?? range.from;
      const end = Math.max(start, toMillis(event.ended_at) ?? start);
      const left = positionOf(start, range);
      return {
        id: event.id,
        lane: laneOf(event.event_type),
        incidentId: event.incident_id,
        left,
        width: Math.max(0, positionOf(end, range) - left),
        tone: severityTone(event.severity),
        title:
          event.event_type === "PROCTOR_MANUAL" && typeof event.payload?.title === "string"
            ? event.payload.title
            : t(`proctoring.eventType.${event.event_type}`, { defaultValue: event.event_type }),
        time: formatOffset(start, range.origin),
        startedAt: start,
      };
    })
    .sort((left, right) => left.startedAt - right.startedAt);
}

/** Длительность попытки в минутах (до сдачи или до текущего момента), не меньше 1. */
export function attemptMinutes(session: { started_at: string | null; submitted_at: string | null }, now: number): number | null {
  const start = toMillis(session.started_at);
  if (start === null) return null;
  const end = toMillis(session.submitted_at) ?? now;
  return Math.max(1, Math.round((end - start) / 60_000));
}

/**
 * Детерминированное резюме: число событий за время попытки, самое серьёзное событие с
 * временем от начала, сколько решено и сколько ждёт. Не содержит оценок, которых нет в данных.
 */
export function buildSummary(
  t: TFunction,
  incidents: readonly Incident[],
  counts: ReviewCounts,
  session: { started_at: string | null; submitted_at: string | null },
  origin: number | null,
  now: number,
): string[] {
  const academic = incidents.filter((item) => !isTechnicalIncident(item));
  if (!academic.length) {
    const lines = [t("review.summary.none")];
    if (counts.technical > 0) lines.push(t("review.summary.technical", { count: counts.technical }));
    return lines;
  }
  const lines: string[] = [];
  const minutes = attemptMinutes(session, now);
  lines.push(t("review.summary.events", { count: academic.length, minutes: minutes ?? "—" }));
  const strongest = [...academic].sort(
    (left, right) =>
      severityRank(right.severity) - severityRank(left.severity) ||
      (incidentConfidence(right) ?? 0) - (incidentConfidence(left) ?? 0) ||
      (toMillis(left.started_at) ?? 0) - (toMillis(right.started_at) ?? 0),
  )[0];
  const start = toMillis(strongest.started_at);
  lines.push(
    t("review.summary.main", {
      title: incidentTitle(t, strongest),
      time: start !== null && origin !== null ? formatOffset(start, origin) : "—",
      band: t(`risk.band.${severityTone(strongest.severity) === "tech" ? "ok" : severityTone(strongest.severity)}`),
    }),
  );
  const decided = counts.total - counts.pending;
  lines.push(counts.pending === 0 ? t("review.summary.allDone") : t("review.summary.progress", { decided, total: counts.total, pending: counts.pending }));
  if (counts.technical > 0) lines.push(t("review.summary.technical", { count: counts.technical }));
  return lines;
}

// --- Полная запись попытки ----------------------------------------------------------------------

export interface RecordingSpan {
  segment: Evidence;
  start: number;
  end: number;
}

/** Загруженные фрагменты записи как отрезки времени (по началу). */
export function recordingSpans(segments: readonly Evidence[]): RecordingSpan[] {
  return segments
    .filter((segment) => segment.status === "AVAILABLE")
    .map((segment) => {
      const start = toMillis(segment.started_at) ?? 0;
      const end = toMillis(segment.ended_at) ?? start + segment.duration_ms;
      return { segment, start, end: Math.max(end, start + 1) };
    })
    .sort((left, right) => left.start - right.start);
}

/**
 * Что играть в момент `at`: фрагмент, внутри которого он лежит (смещение — секунды от начала
 * фрагмента), иначе ближайший следующий с его начала; null — после `at` записи нет.
 */
export function spanAt(spans: readonly RecordingSpan[], at: number): { span: RecordingSpan; offset: number } | null {
  const inside = spans.find((span) => at >= span.start && at < span.end);
  if (inside) return { span: inside, offset: (at - inside.start) / 1000 };
  const next = spans.find((span) => span.start > at);
  return next ? { span: next, offset: 0 } : null;
}

/** Инциденты, идущие в момент `at` (с запасом `padMs` по краям — короткие события видны дольше). */
export function incidentsAt<T extends Pick<Incident, "started_at" | "ended_at">>(incidents: readonly T[], at: number, padMs = 2_000): T[] {
  return incidents.filter((incident) => {
    const start = toMillis(incident.started_at);
    if (start === null) return false;
    const end = toMillis(incident.ended_at) ?? start;
    return at >= start - padMs && at <= end + padMs;
  });
}
