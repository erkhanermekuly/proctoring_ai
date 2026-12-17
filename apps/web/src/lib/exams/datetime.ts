/**
 * `<input type="datetime-local">` works in the user's local time zone without an offset; the
 * API stores and returns UTC with a `Z` suffix. These helpers convert between the two.
 */
import { parseServerDate } from "../time";

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Server ISO (UTC) → `YYYY-MM-DDTHH:mm` in the local time zone ("" when empty/invalid). */
export function isoToLocalInput(iso: string | null | undefined): string {
  const millis = parseServerDate(iso ?? "");
  if (Number.isNaN(millis)) return "";
  const date = new Date(millis);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const LOCAL_INPUT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** `YYYY-MM-DDTHH:mm` (local) → ISO UTC with `Z`; null for an empty or invalid value. */
export function localInputToIso(value: string): string | null {
  const match = LOCAL_INPUT.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hours, minutes, seconds] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hours), Number(minutes), Number(seconds ?? 0));
  if (Number.isNaN(date.getTime()) || date.getMonth() !== Number(month) - 1) return null;
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** IANA name of the browser time zone for hints ("Asia/Almaty"); empty when unknown. */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
}

/** Minutes between two ISO instants (NaN when either is invalid). */
export function minutesBetween(startIso: string, endIso: string): number {
  return (parseServerDate(endIso) - parseServerDate(startIso)) / 60_000;
}
