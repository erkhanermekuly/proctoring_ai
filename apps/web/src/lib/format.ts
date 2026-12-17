import i18n, { intlLocale } from "../i18n";
import { parseServerDate } from "./time";

type DateInput = string | number | Date | null | undefined;

// Конструкторы Intl дороги (разбор локали и опций), а форматирование идёт в списках и
// опрашиваемых экранах: один форматтер на вид и язык (3 языка × 6 видов).
const formatters = new Map<string, unknown>();

function cached<T>(kind: string, language: string, create: (locale: string) => T): T {
  const locale = intlLocale(language);
  const key = `${kind}|${locale}`;
  let formatter = formatters.get(key) as T | undefined;
  if (formatter === undefined) {
    formatter = create(locale);
    formatters.set(key, formatter);
  }
  return formatter;
}

function toDate(value: DateInput): Date | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const millis = typeof value === "number" ? value : parseServerDate(value);
  return Number.isNaN(millis) ? null : new Date(millis);
}

export function formatDateTime(value: DateInput, language: string = i18n.language): string {
  const date = toDate(value);
  if (!date) return i18n.t("common.empty");
  return cached("dateTime", language, (locale) => new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" })).format(date);
}

export function formatDate(value: DateInput, language: string = i18n.language): string {
  const date = toDate(value);
  if (!date) return i18n.t("common.empty");
  return cached("date", language, (locale) => new Intl.DateTimeFormat(locale, { dateStyle: "long" })).format(date);
}

export function formatTime(value: DateInput, language: string = i18n.language): string {
  const date = toDate(value);
  if (!date) return i18n.t("common.empty");
  return cached("time", language, (locale) => new Intl.DateTimeFormat(locale, { timeStyle: "medium" })).format(date);
}

export function formatRelativeSeconds(
  value: DateInput,
  now: number = Date.now(),
  language: string = i18n.language,
): string {
  const date = toDate(value);
  if (!date) return i18n.t("common.empty");
  const seconds = Math.round((date.getTime() - now) / 1000);
  const formatter = cached("relative", language, (locale) => new Intl.RelativeTimeFormat(locale, { numeric: "auto" }));
  if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
  if (Math.abs(seconds) < 3600) return formatter.format(Math.round(seconds / 60), "minute");
  if (Math.abs(seconds) < 86_400) return formatter.format(Math.round(seconds / 3600), "hour");
  return formatter.format(Math.round(seconds / 86_400), "day");
}

export function formatNumber(value: number, language: string = i18n.language): string {
  return cached("number", language, (locale) => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 })).format(value);
}

export function formatBytes(bytes: number, language: string = i18n.language): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${formatNumber(value, language)} ${units[unit]}`;
}

export function formatPercent(fraction: number, language: string = i18n.language): string {
  return cached("percent", language, (locale) => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 })).format(fraction);
}

export function initials(fullName: string): string {
  return fullName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

export function firstName(fullName: string): string {
  return fullName.split(/\s+/).filter(Boolean)[0] ?? fullName;
}
