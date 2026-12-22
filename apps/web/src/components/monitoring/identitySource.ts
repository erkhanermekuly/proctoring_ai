import type { TFunction } from "i18next";

import { formatDateTime } from "../../lib/format";

/** Кто подтвердил личность (apps/api/app/identity_sources.py). Это не вывод о нарушении. */
export const IDENTITY_SOURCES = [
  "SERVER_VERIFIED",
  "LOCAL_DEVICE_VERIFIED",
  "IN_PERSON_VERIFIED",
  "REVIEWER_VERIFIED",
  "REJECTED",
  "MANUAL_REVIEW",
  "UNAVAILABLE",
] as const;

export interface IdentitySummary {
  source: string;
  verified_at: string | null;
  required: boolean;
  rechecked_at: string | null;
  continuity_lost_at: string | null;
}

/** «подтверждена сервером (1:1) · 21.12.2026, 10:02»; незнакомый источник — «нет данных». */
export function identitySourceText(t: TFunction, source: string, verifiedAt: string | null | undefined, language: string): string {
  const known = (IDENTITY_SOURCES as readonly string[]).includes(source) ? source : "UNAVAILABLE";
  const label = t(`monitoring.identitySource.${known}`);
  return verifiedAt ? `${label} · ${formatDateTime(verifiedAt, language)}` : label;
}

/** Строки о личности для разбора попытки; если проверка не требовалась и её не было — пусто. */
export function identityLines(t: TFunction, identity: IdentitySummary, language: string): string[] {
  if (!identity.required && identity.source === "UNAVAILABLE") return [];
  const lines = [t("monitoring.identityLine.source", { source: identitySourceText(t, identity.source, identity.verified_at, language) })];
  if (identity.continuity_lost_at) {
    lines.push(t("monitoring.identityLine.lost", { date: formatDateTime(identity.continuity_lost_at, language) }));
  }
  if (identity.rechecked_at) {
    lines.push(t("monitoring.identityLine.rechecked", { date: formatDateTime(identity.rechecked_at, language) }));
  }
  return lines;
}
