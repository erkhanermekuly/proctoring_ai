/** Formatting helpers of the account screens (pure functions, unit-tested). */

/** Groups the base32 TOTP secret by 4 characters for manual entry. */
export function formatSecret(secret: string): string {
  return secret.replace(/(.{4})/g, "$1 ").trim();
}

/** Digits of a TOTP code without spaces; `null` when it is not 6 digits. */
export function normalizeTotp(code: string): string | null {
  const compact = code.replace(/[\s-]+/g, "");
  return /^\d{6}$/.test(compact) ? compact : null;
}
