/**
 * Численные утилиты, общие для Risk Engine (без зависимостей от Node/DOM).
 */

/**
 * Эквивалент Python `round(x, 6)`.
 *
 * Python округляет по точному десятичному значению double с правилом
 * «half to even». `Number.prototype.toFixed` также работает по точному
 * значению, но при ничьей выбирает большее n. Ничья на 7-м знаке возможна
 * только для двоично-рациональных x со знаменателем ровно 2^7
 * (x·128 — нечётное целое); этот случай обрабатывается отдельно.
 */
export function round6(x: number): number {
  if (!Number.isFinite(x)) {
    return x;
  }
  const scaled = x * 128; // умножение на степень двойки точное
  if (Number.isInteger(scaled) && scaled % 2 !== 0) {
    const n = Math.floor(x * 1e6); // для таких x произведение точное
    return (n % 2 === 0 ? n : n + 1) / 1e6;
  }
  return Number(x.toFixed(6));
}

/** Сравнение строк по кодовым единицам — как `sorted()` в Python для ASCII-имён. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Безопасный доступ к ключу словаря без учёта прототипа (аналог `dict.get`). */
export function dictGet<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
