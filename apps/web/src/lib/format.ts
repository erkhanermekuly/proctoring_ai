import i18n, { intlLocale } from "../i18n";
import { parseServerDate } from "./time";

type DateInput = string | number | Date | null | undefined;

function toDate(value: DateInput): Date | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const millis = typeof value === "number" ? value : parseServerDate(value);
  return Number.isNaN(millis) ? null : new Date(millis);
}

export function formatDateTime(value: DateInput, language: string = i18n.language): string {
  const date = toDate(value);
  if (!date) return i18n.t("common.empty");
  return new Intl.DateTimeFormat(intlLocale(language), {
    dateStyle: "short",
    timeStyle: "short",
  }).format(date);
}

export function formatDate(value: DateInput, language: string = i18n.language): string {
  const date = toDate(value);
  if (!date) return i18n.t("common.empty");
  return new Intl.DateTimeFormat(intlLocale(language), { dateStyle: "long" }).format(date);
}

export function formatTime(value: DateInput, language: string = i18n.language): string {
  const date = toDate(value);
  if (!date) return i18n.t("common.empty");
  return new Intl.DateTimeFormat(intlLocale(language), { timeStyle: "medium" }).format(date);
}

export function formatRelativeSeconds(
  value: DateInput,
  now: number = Date.now(),
  language: string = i18n.language,
): string {
  const date = toDate(value);
  if (!date) return i18n.t("common.empty");
  const seconds = Math.round((date.getTime() - now) / 1000);
  const formatter = new Intl.RelativeTimeFormat(intlLocale(language), { numeric: "auto" });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
  if (Math.abs(seconds) < 3600) return formatter.format(Math.round(seconds / 60), "minute");
  if (Math.abs(seconds) < 86_400) return formatter.format(Math.round(seconds / 3600), "hour");
  return formatter.format(Math.round(seconds / 86_400), "day");
}

export function formatNumber(value: number, language: string = i18n.language): string {
  return new Intl.NumberFormat(intlLocale(language), { maximumFractionDigits: 2 }).format(value);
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
  return new Intl.NumberFormat(intlLocale(language), {
    style: "percent",
    maximumFractionDigits: 0,
  }).format(fraction);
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
