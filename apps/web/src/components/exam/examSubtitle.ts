import type { TFunction } from "i18next";

import { intlLocale } from "../../i18n";
import type { SystemCheckResult } from "../../lib/examCore";
import { parseServerDate } from "../../lib/time";
import type { StudentExam } from "../../lib/types/delivery";

function sameDay(left: Date, right: Date): boolean {
  return left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate();
}

/** «30.09, 10:00 — 11:30» (the end without the date when it is the same day). */
export function examWindow(exam: Pick<StudentExam, "starts_at" | "ends_at">, language: string): string {
  const start = new Date(parseServerDate(exam.starts_at));
  const end = new Date(parseServerDate(exam.ends_at));
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return "";
  const locale = intlLocale(language);
  const dateTime = new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
  return `${dateTime.format(start)} — ${sameDay(start, end) ? time.format(end) : dateTime.format(end)}`;
}

/** Header subtitle of the pre-exam flow: window · duration (+ extra time) · questions (when known). */
export function examSubtitle(
  t: TFunction,
  language: string,
  exam: StudentExam,
  extraMinutes: number,
  questionCount: number | null | undefined,
): string {
  const parts = [
    examWindow(exam, language),
    extraMinutes > 0
      ? t("student.header.durationExtra", { minutes: exam.duration_minutes, extra: extraMinutes })
      : t("student.header.duration", { count: exam.duration_minutes }),
    typeof questionCount === "number" && questionCount > 0 ? t("student.header.questions", { count: questionCount }) : null,
  ];
  return parts.filter(Boolean).join(" · ");
}

/** Stepper detail of a passed system check, from the real check result. */
export function systemCheckSummary(t: TFunction, result: SystemCheckResult | null, exam: StudentExam): string | null {
  if (!result) return null;
  const checks: Array<[string, boolean, boolean]> = [
    ["camera", exam.requires_camera, result.camera],
    ["microphone", exam.requires_microphone, result.microphone],
    ["screen", exam.requires_screen_share, result.screen_share],
    ["browser", true, result.browser_supported],
  ];
  const ok = checks.filter(([, required, passed]) => required && passed).map(([key]) => t(`student.check.names.${key}`));
  const failed = checks.filter(([, required, passed]) => required && !passed).map(([key]) => t(`student.check.${key}Failed`));
  const latency = result.details.latency_ms;
  const network = result.network_ok
    ? typeof latency === "number"
      ? t("student.check.networkLatency", { ms: latency })
      : t("student.check.networkOk")
    : t("student.check.networkFailed");
  const text = [ok.length ? t("student.check.allOk", { list: ok.join(", ") }) : null, ...failed, network].filter(Boolean).join(" · ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const STORAGE_PREFIX = "proctoring.systemCheck.";

/** The last system check of this attempt, kept for the stepper across a page reload. */
export function rememberSystemCheck(sessionId: string, result: SystemCheckResult): void {
  try {
    sessionStorage.setItem(STORAGE_PREFIX + sessionId, JSON.stringify(result));
  } catch {
    /* storage unavailable: the stepper falls back to a neutral text */
  }
}

export function recallSystemCheck(sessionId: string): SystemCheckResult | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_PREFIX + sessionId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SystemCheckResult;
    return parsed && typeof parsed === "object" && parsed.details ? parsed : null;
  } catch {
    return null;
  }
}
