import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ADMIN_EMAIL, API_URL, IMAGES_DIR, ORG_SLUG, bootstrapAdminPassword } from "./env";
import { readJson, writeJson } from "./state";
import { markStepUsed, nextTotp } from "./totp";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Login rate limits of the API: 10 attempts/min per account (successful ones too) and 120
 * failed attempts/min per IP. Every sign-in of the suite — API and UI — goes through this
 * file-based per-account throttle (9 per 61 s) so no scenario trips the limiter by accident.
 */
const MAX_LOGINS_PER_ACCOUNT_PER_MINUTE = 8;

export async function throttleLogin(email: string, label = "login"): Promise<void> {
  const account = email.toLowerCase();
  for (;;) {
    const now = Date.now();
    const all = readJson<Record<string, number[]>>("logins.json", {});
    const log = (all[account] ?? []).filter((at) => now - at < 61_000);
    if (log.length < MAX_LOGINS_PER_ACCOUNT_PER_MINUTE) {
      log.push(now);
      all[account] = log;
      writeJson("logins.json", all);
      return;
    }
    const waitMs = 61_000 - (now - Math.min(...log)) + 500;
    console.log(`[throttle] ${label} ${account}: waiting ${Math.round(waitMs / 1000)} s (login limit 10/min per account)`);
    await sleep(waitMs);
  }
}

export interface ApiResult<T = any> {
  status: number;
  ok: boolean;
  json: T;
  text: string;
  headers: Headers;
}

export interface Credentials {
  email: string;
  password: string;
  /** Base32 TOTP secret when MFA is enabled for the account. */
  totpSecret?: string | null;
  recoveryCodes?: string[];
}

export type CredentialSource = () => Credentials;

export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  setup_required: string | null;
  access_expires_at: string;
  refresh_expires_at?: string;
}

interface StoredTokens {
  access: string | null;
  refresh: string | null;
  accessExp: number;
  setupRequired?: string | null;
}

export const REFRESH_COOKIE = "proctoring_refresh";
export const SESSION_MARKER_COOKIE = "proctoring_session";

/** `name=value` of a Set-Cookie header list (Node 20 `Headers.getSetCookie`). */
export function setCookieValue(headers: Headers, name: string): { value: string; attributes: string } | null {
  const list = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  for (const line of list) {
    const [pair, ...rest] = line.split(";");
    const index = pair.indexOf("=");
    if (index > 0 && pair.slice(0, index).trim() === name) {
      return { value: pair.slice(index + 1).trim(), attributes: rest.join(";").trim() };
    }
  }
  return null;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
  }
}

const registry = new Map<string, ApiClient>();

/**
 * REST client used for seeding and server-side verification. Tokens follow the Phase B contract:
 * the refresh token only travels in the HttpOnly cookie `proctoring_refresh` (read from
 * Set-Cookie, sent back as a Cookie header with `X-Requested-With: XMLHttpRequest`), access tokens
 * live `expires_in` seconds (2 minutes on the e2e stack). MFA accounts answer the login challenge
 * with a TOTP code (`POST /auth/mfa/verify`). Tokens are kept in .state/tokens.json so worker
 * restarts do not cost new sign-ins (rate limit 10/min per account).
 */
export class ApiClient {
  private access: string | null = null;
  private refresh: string | null = null;
  private accessExp = 0;
  private renewing: Promise<void> | null = null;
  /** `setup_required` of the last token response (PASSWORD_CHANGE_REQUIRED / MFA_ENROLLMENT_REQUIRED). */
  setupRequired: string | null = null;

  private constructor(
    readonly email: string,
    private readonly source: CredentialSource,
  ) {
    const stored = readJson<Record<string, StoredTokens>>("tokens.json", {})[email];
    if (stored) {
      this.access = stored.access;
      this.refresh = stored.refresh;
      this.accessExp = stored.accessExp;
      this.setupRequired = stored.setupRequired ?? null;
    }
  }

  static for(email: string, source: CredentialSource | Credentials): ApiClient {
    const key = email.toLowerCase();
    const provider: CredentialSource = typeof source === "function" ? source : () => source;
    let client = registry.get(key);
    if (!client) {
      client = new ApiClient(key, provider);
      registry.set(key, client);
    } else {
      (client as unknown as { source: CredentialSource }).source = provider;
    }
    return client;
  }

  static admin(): ApiClient {
    return ApiClient.for(ADMIN_EMAIL, adminCredentials);
  }

  /** Drops cached tokens (after a password change or a revoked session). */
  forget(): void {
    this.access = null;
    this.refresh = null;
    this.accessExp = 0;
    this.persist();
  }

  private persist(): void {
    const all = readJson<Record<string, StoredTokens>>("tokens.json", {});
    all[this.email] = { access: this.access, refresh: this.refresh, accessExp: this.accessExp, setupRequired: this.setupRequired };
    writeJson("tokens.json", all);
  }

  /** Stores a TokenResponse and the rotated refresh cookie. */
  adopt(tokens: TokenResponse, headers: Headers): void {
    this.access = tokens.access_token;
    this.accessExp = Date.now() + (Number(tokens.expires_in) || 60) * 1000;
    this.setupRequired = tokens.setup_required ?? null;
    const cookie = setCookieValue(headers, REFRESH_COOKIE);
    if (cookie?.value) this.refresh = cookie.value;
    this.persist();
  }

  /** Raw login request (no MFA handling): used by contract tests. */
  static async rawLogin(email: string, password: string, org = ORG_SLUG, throttle = true): Promise<Response> {
    if (throttle) await throttleLogin(email, "raw");
    return fetch(`${API_URL}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ organization_slug: org, email, password }),
    });
  }

  async login(): Promise<void> {
    const creds = this.source();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await throttleLogin(this.email, "api");
      const response = await ApiClient.rawLogin(this.email, creds.password, ORG_SLUG, false);
      if (response.status === 429) {
        const retry = Number(response.headers.get("retry-after") ?? "60");
        console.log(`[api] login ${this.email}: 429, retrying in ${retry}s`);
        await sleep((Number.isFinite(retry) ? retry : 60) * 1000 + 500);
        continue;
      }
      const text = await response.text();
      if (!response.ok) throw new ApiError(`login ${this.email} failed: HTTP ${response.status} ${text.slice(0, 300)}`, response.status, text);
      const body = JSON.parse(text);
      if (body.mfa_required) {
        await this.verifyMfa(body.mfa_token, creds);
        return;
      }
      this.adopt(body as TokenResponse, response.headers);
      return;
    }
    throw new Error(`login ${this.email}: rate limited too many times`);
  }

  private async verifyMfa(mfaToken: string, creds: Credentials): Promise<void> {
    if (!creds.totpSecret) throw new Error(`login ${this.email}: MFA required but no TOTP secret is known`);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { code } = await nextTotp(creds.totpSecret, `api ${this.email}`);
      const response = await fetch(`${API_URL}/auth/mfa/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ mfa_token: mfaToken, code }),
      });
      const text = await response.text();
      if (response.ok) {
        this.adopt(JSON.parse(text) as TokenResponse, response.headers);
        return;
      }
      if (response.status === 429) {
        await sleep((Number(response.headers.get("retry-after") ?? "30") || 30) * 1000 + 500);
        continue;
      }
      if (response.status === 401 && text.includes("MFA_CODE_INVALID")) {
        console.log(`[api] ${this.email}: TOTP code rejected (step already used?), trying the next step`);
        continue;
      }
      throw new ApiError(`mfa verify ${this.email}: HTTP ${response.status} ${text.slice(0, 300)}`, response.status, text);
    }
    throw new Error(`mfa verify ${this.email}: no code accepted`);
  }

  private async refreshTokens(): Promise<boolean> {
    if (!this.refresh) return false;
    const response = await fetch(`${API_URL}/auth/refresh`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Cookie: `${REFRESH_COOKIE}=${this.refresh}; ${SESSION_MARKER_COOKIE}=1`,
        "X-Requested-With": "XMLHttpRequest",
      },
    });
    if (!response.ok) {
      this.access = null;
      this.refresh = null;
      this.persist();
      return false;
    }
    this.adopt((await response.json()) as TokenResponse, response.headers);
    return true;
  }

  async token(): Promise<string> {
    if (this.access && this.accessExp - Date.now() > 15_000) return this.access;
    if (!this.renewing) {
      this.renewing = (async () => {
        if (!(await this.refreshTokens())) await this.login();
      })().finally(() => {
        this.renewing = null;
      });
    }
    await this.renewing;
    if (!this.access) throw new Error(`no access token for ${this.email}`);
    return this.access;
  }

  async req<T = any>(
    method: string,
    path: string,
    body?: unknown,
    options: { headers?: Record<string, string>; raw?: Uint8Array | Buffer | string; retry429?: boolean } = {},
  ): Promise<ApiResult<T>> {
    const send = async () => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${await this.token()}`,
        Accept: "application/json",
        ...options.headers,
      };
      let payload: BodyInit | undefined;
      if (options.raw !== undefined) payload = options.raw as unknown as BodyInit;
      else if (body !== undefined) {
        payload = JSON.stringify(body);
        headers["Content-Type"] = "application/json";
      }
      return fetch(`${API_URL}${path}`, { method, headers, body: payload });
    };
    let response = await send();
    if (response.status === 401) {
      this.access = null;
      response = await send();
    }
    for (let attempt = 0; response.status === 429 && options.retry429 !== false && attempt < 3; attempt += 1) {
      const retry = Number(response.headers.get("retry-after") ?? "10");
      console.log(`[api] ${method} ${path}: 429, retrying in ${retry}s`);
      await sleep((Number.isFinite(retry) ? retry : 10) * 1000 + 300);
      response = await send();
    }
    const text = await response.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: response.status, ok: response.ok, json: json as T, text, headers: response.headers };
  }

  get<T = any>(path: string) {
    return this.req<T>("GET", path);
  }
  post<T = any>(path: string, body?: unknown) {
    return this.req<T>("POST", path, body);
  }
  patch<T = any>(path: string, body?: unknown) {
    return this.req<T>("PATCH", path, body);
  }
  put<T = any>(path: string, body?: unknown) {
    return this.req<T>("PUT", path, body);
  }
  delete<T = any>(path: string) {
    return this.req<T>("DELETE", path);
  }

  /** Like `req`, but throws unless the status is one of `expected`. */
  async must<T = any>(method: string, path: string, body?: unknown, expected: number[] = [200, 201, 204]): Promise<T> {
    const result = await this.req<T>(method, path, body);
    if (!expected.includes(result.status)) {
      throw new ApiError(`${method} ${path} → HTTP ${result.status}: ${result.text.slice(0, 500)}`, result.status, result.text);
    }
    return result.json;
  }

  /**
   * Finishes a pending account setup through the API (fallback when the UI flow did not):
   * PASSWORD_CHANGE_REQUIRED → POST /account/password; MFA_ENROLLMENT_REQUIRED → setup + enable;
   * FACE_ENROLLMENT_REQUIRED → PUT /account/face-reference with fixtures-data/face.jpg (the same
   * face as the fake camera, so identity checks before exams match it).
   * Returns the new credentials to persist.
   */
  async completeSetup(newPassword: string): Promise<Partial<Credentials>> {
    const changes: Partial<Credentials> = {};
    await this.token();
    if (this.setupRequired === "PASSWORD_CHANGE_REQUIRED") {
      const current = this.source().password;
      const result = await this.req<TokenResponse>("POST", "/account/password", { current_password: current, new_password: newPassword });
      if (!result.ok) throw new ApiError(`password change ${this.email}: ${result.status} ${result.text}`, result.status, result.text);
      this.adopt(result.json, result.headers);
      changes.password = newPassword;
    }
    if (this.setupRequired === "MFA_ENROLLMENT_REQUIRED") {
      const setup = await this.must<{ secret: string }>("POST", "/account/mfa/setup");
      const { code, step } = await nextTotp(setup.secret, `enable ${this.email}`);
      const enabled = await this.must<{ recovery_codes: string[] }>("POST", "/account/mfa/enable", { code });
      markStepUsed(setup.secret, step);
      changes.totpSecret = setup.secret;
      changes.recoveryCodes = enabled.recovery_codes;
      // The access token stays valid; the next refresh drops setup_required.
      this.setupRequired = null;
      this.persist();
    }
    if (this.setupRequired === "FACE_ENROLLMENT_REQUIRED") {
      const status = await this.must<{ consent_version: string }>("GET", "/account/face-reference");
      const photo = fs.readFileSync(path.join(IMAGES_DIR, "face.jpg"));
      const enrolled = await this.req("PUT", "/account/face-reference", undefined, {
        raw: photo,
        headers: {
          "Content-Type": "image/jpeg",
          "X-Content-Sha256": crypto.createHash("sha256").update(photo).digest("hex"),
          "X-Face-Consent": status.consent_version,
        },
      });
      if (!enrolled.ok) throw new ApiError(`face enrollment ${this.email}: ${enrolled.status} ${enrolled.text}`, enrolled.status, enrolled.text);
      this.setupRequired = null;
      this.persist();
    }
    return changes;
  }
}

// ---------------------------------------------------------------------------------------------
// Administrator credentials: the bootstrap password is replaced and MFA enrolled by 00-setup.
// .state/admin.json holds the current password, TOTP secret and recovery codes — never delete
// it while the stack lives (the administrator could not sign in any more).
// ---------------------------------------------------------------------------------------------

export interface AdminState extends Credentials {
  changedAt?: string;
  /** New password saved before it is submitted (recovery when a run dies mid-setup). */
  pendingPassword?: string;
  /** TOTP secret shown by the setup before it was confirmed. */
  pendingTotpSecret?: string;
}

export function loadAdminState(): AdminState | null {
  return readJson<AdminState | null>("admin.json", null);
}

export function saveAdminState(state: AdminState): void {
  writeJson("admin.json", state);
}

export function adminCredentials(): Credentials {
  const stored = loadAdminState();
  if (stored?.password) return { ...stored, totpSecret: stored.totpSecret ?? stored.pendingTotpSecret ?? null };
  return { email: ADMIN_EMAIL, password: bootstrapAdminPassword() };
}

/** Polls `probe` until it returns a truthy value or the timeout elapses. */
export async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs: number,
  intervalMs = 1_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}: ${String(last)}`);
    await sleep(intervalMs);
  }
}

export function iso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}
