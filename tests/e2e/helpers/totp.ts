import crypto from "node:crypto";

import { readJson, writeJson } from "./state";

/**
 * RFC 6238 TOTP (HMAC-SHA1, 30 s, 6 digits) for the MFA flows of the suite.
 *
 * The server accepts a code only for a step newer than the last one used by that account (and
 * within ±1 step of its clock), so every code the suite submits reserves its step in
 * .state/totp.json: the next code is for max(current step, last used + 1), and when that is more
 * than one step ahead we wait for the clock. This allows two sign-ins per 30-second window.
 */
export const TOTP_PERIOD_SECONDS = 30;
const DIGITS = 6;
const STATE_FILE = "totp.json";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function normaliseSecret(secret: string): string {
  return secret.replace(/[\s-]+/g, "").toUpperCase();
}

export function base32Decode(secret: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = normaliseSecret(secret).replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error(`invalid base32 character in TOTP secret`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function hotp(secret: string, counter: number): string {
  const key = base32Decode(secret);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac("sha1", key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % 10 ** DIGITS).padStart(DIGITS, "0");
}

export function currentStep(now = Date.now()): number {
  return Math.floor(now / 1000 / TOTP_PERIOD_SECONDS);
}

function key(secret: string): string {
  return crypto.createHash("sha256").update(normaliseSecret(secret)).digest("hex").slice(0, 16);
}

export function lastUsedStep(secret: string): number {
  return readJson<Record<string, number>>(STATE_FILE, {})[key(secret)] ?? 0;
}

export function markStepUsed(secret: string, step: number): void {
  const all = readJson<Record<string, number>>(STATE_FILE, {});
  all[key(secret)] = Math.max(all[key(secret)] ?? 0, step);
  writeJson(STATE_FILE, all);
}

/**
 * The next code the server will accept for this secret. The step is reserved immediately (a
 * code is either used or burnt). Waits when the account already used the current and the next
 * step.
 */
export async function nextTotp(secret: string, label = "totp"): Promise<{ code: string; step: number }> {
  for (;;) {
    const now = Date.now();
    const step = currentStep(now);
    // Keep a safety margin: a code for the current step generated in its last second may reach
    // the server in the next step (still inside the ±1 window, but leave room for slow requests).
    const candidate = Math.max(step, lastUsedStep(secret) + 1);
    if (candidate <= step + 1) {
      markStepUsed(secret, candidate);
      return { code: hotp(secret, candidate), step: candidate };
    }
    const waitMs = (candidate - 1) * TOTP_PERIOD_SECONDS * 1000 - now + 300;
    console.log(`[totp] ${label}: waiting ${Math.ceil(waitMs / 1000)} s for a fresh 30-second step`);
    await sleep(Math.max(waitMs, 200));
  }
}
