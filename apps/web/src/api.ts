/**
 * HTTP layer for the web client (see docs/api/contracts.md, "Аутентификация", "Учётные
 * записи и безопасность (F1)" and "Клиентские модули").
 *
 * - The access token lives only in this module's memory; it is never persisted.
 * - The refresh token lives only in the HttpOnly cookie set by the server (never in JSON).
 * - `apiFetch` adds `Authorization`, refreshes once on 401 and retries once; without a
 *   caller signal every request gets a timeout (15 s, longer for large uploads).
 * - Refresh is single-flight in the tab and serialized across tabs with
 *   `navigator.locks` ("proctoring-token-refresh"); logout and a user switch propagate to
 *   other tabs via BroadcastChannel; an offline logout is repeated on the next start.
 * - The refresh timer uses `expires_in` (seconds from the response), not the absolute
 *   expiry compared with a possibly wrong local clock.
 */

import {
  broadcastAuth,
  clearPendingLogout,
  hasPendingLogout,
  hasSessionMarker,
  listenAuthBroadcast,
  rememberPendingLogout,
  reloadPage,
  tokenSubject,
} from "./lib/authSession";
import {
  ApiError,
  DEFAULT_TIMEOUT_MS,
  isAbortError,
  messageFromDetail,
  networkError,
  timeoutSignal,
  toApiError,
  withTimeout,
  type ErrorBody,
} from "./lib/apiCore";
import { isolateLocalOrigin } from "./proctoring/storageScope";

export { ApiError, DEFAULT_TIMEOUT_MS, isAbortError, requestTimeoutMs, toApiError } from "./lib/apiCore";

export const API_BASE = "/api/v1";
const REFRESH_LOCK = "proctoring-token-refresh";
const REFRESH_LEAD_MS = 60_000;
const REFRESH_RETRY_MS = 15_000;
const DEFAULT_ACCESS_LIFETIME_MS = 15 * 60_000;
const SETUP_CODES = new Set(["PASSWORD_CHANGE_REQUIRED", "MFA_ENROLLMENT_REQUIRED", "FACE_ENROLLMENT_REQUIRED"]);

export interface Role {
  id: string;
  code: string;
  name: string;
}

export interface UserGroupRef {
  id: string;
  name: string;
}

export interface User {
  id: string;
  organization_id: string;
  email: string;
  full_name: string;
  status: string;
  roles: Role[];
  permissions?: string[];
  created_at?: string;
  must_change_password?: boolean;
  /** Until when the issued temporary password is valid (administrators and the group owner). */
  temporary_password_expires_at?: string | null;
  relaxed_dev_password?: boolean;
  mfa_enabled?: boolean;
  mfa_required?: boolean;
  /** Reference face photo is saved / required for the user's roles. */
  face_enrolled?: boolean;
  face_required?: boolean;
  /** Профиль обработки организации (только `/auth/me`): LOCAL_ONLY — медиа обрабатываются на устройстве. */
  processing_profile?: string | null;
  groups?: UserGroupRef[];
  last_login_at?: string | null;
}

export type AccountSetup = "PASSWORD_CHANGE_REQUIRED" | "MFA_ENROLLMENT_REQUIRED" | "FACE_ENROLLMENT_REQUIRED";

export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  setup_required?: AccountSetup | null;
  access_expires_at: string;
  refresh_expires_at?: string;
}

interface MfaChallengeBody {
  mfa_required: true;
  mfa_token: string;
  email_challenge?: boolean;
  mfa_expires_at: string;
  expires_in?: number;
}

export type LoginResult =
  | { status: "authenticated"; setupRequired: AccountSetup | null }
  | { status: "mfa_required"; mfaToken: string; emailChallenge?: boolean; expiresInMs: number };

export type RestoreResult = "authenticated" | "unauthenticated" | "offline";

// ---------------------------------------------------------------------------
// Token state (memory only)
// ---------------------------------------------------------------------------

type AuthListener = (authenticated: boolean) => void;

let accessToken: string | null = null;
let accessExpiresAt = 0;
let accessSubject: string | null = null;
let setupRequired: AccountSetup | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let refreshInFlight: Promise<boolean> | null = null;
let lastNotified: boolean | null = null;
const listeners = new Set<AuthListener>();

function notify(): void {
  const authenticated = accessToken !== null;
  if (authenticated === lastNotified) return;
  lastNotified = authenticated;
  listeners.forEach((listener) => {
    try {
      listener(authenticated);
    } catch {
      /* a listener must never break the auth layer */
    }
  });
}

/** Offline, timeout, 5xx or 429: worth a retry, never a reason to sign the user out. */
export function isTransient(error: unknown): boolean {
  return error instanceof ApiError && (error.isNetwork || error.status >= 500 || error.status === 429);
}

function scheduleProactiveRefresh(delayMs?: number): void {
  if (refreshTimer !== undefined) clearTimeout(refreshTimer);
  refreshTimer = undefined;
  if (accessToken === null) return;
  const delay = delayMs ?? Math.max(5_000, accessExpiresAt - Date.now() - REFRESH_LEAD_MS);
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    refreshAccessToken().catch((error: unknown) => {
      // Transient failure: keep the current token and try again shortly.
      if (isTransient(error) && accessToken !== null) scheduleProactiveRefresh(REFRESH_RETRY_MS);
    });
  }, delay);
}

/** Token lifetime measured from the moment the response was received. */
function lifetimeMs(tokens: TokenResponse, response?: Response): number {
  if (typeof tokens.expires_in === "number" && tokens.expires_in > 0) return tokens.expires_in * 1000;
  const expires = Date.parse(tokens.access_expires_at);
  const serverNow = response ? Date.parse(response.headers.get("Date") ?? "") : Number.NaN;
  if (!Number.isNaN(expires) && !Number.isNaN(serverNow)) return Math.max(0, expires - serverNow);
  if (!Number.isNaN(expires)) return Math.max(0, expires - Date.now());
  return DEFAULT_ACCESS_LIFETIME_MS;
}

function setAccess(tokens: TokenResponse, response?: Response): void {
  const subject = tokenSubject(tokens.access_token);
  const switched = accessSubject !== null && subject !== null && subject !== accessSubject;
  accessToken = tokens.access_token;
  accessSubject = subject;
  accessExpiresAt = Date.now() + lifetimeMs(tokens, response);
  setupRequired = tokens.setup_required ?? null;
  scheduleProactiveRefresh();
  notify();
  // The shared cookie now belongs to another user (login in another tab): never keep
  // showing the previous user's data under the new identity.
  if (switched) reloadPage();
}

function clearAccess(): void {
  accessToken = null;
  accessExpiresAt = 0;
  accessSubject = null;
  setupRequired = null;
  if (refreshTimer !== undefined) clearTimeout(refreshTimer);
  refreshTimer = undefined;
  notify();
}

listenAuthBroadcast((message) => {
  if (message.type === "logout") {
    if (accessToken !== null) clearAccess();
  } else if (accessSubject !== null && message.sub !== null && message.sub !== accessSubject) {
    reloadPage();
  }
});

async function performRefresh(): Promise<boolean> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/auth/refresh`, {
      method: "POST",
      credentials: "include",
      headers: { "X-Requested-With": "XMLHttpRequest", Accept: "application/json" },
      signal: timeoutSignal(DEFAULT_TIMEOUT_MS),
    });
  } catch (cause) {
    throw networkError(cause);
  }
  if (response.ok) {
    setAccess((await response.json()) as TokenResponse, response);
    return true;
  }
  // No cookie / revoked family / validation failure: the session is definitively over.
  if (response.status === 401 || response.status === 403 || response.status === 422) {
    clearAccess();
    return false;
  }
  throw await toApiError(response);
}

/**
 * Refreshes the access token using the HttpOnly cookie. Concurrent callers in
 * this tab share one request; tabs are serialized with the Web Locks API.
 * Resolves `false` when the refresh session is gone, throws `ApiError(0)` on
 * network failure (the caller must NOT treat that as a logout).
 */
export function refreshAccessToken(): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;
  const run = async (): Promise<boolean> => {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (locks && typeof locks.request === "function") {
      return (await locks.request(REFRESH_LOCK, performRefresh)) as boolean;
    }
    return performRefresh();
  };
  refreshInFlight = run().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

// ---------------------------------------------------------------------------
// fetch wrappers
// ---------------------------------------------------------------------------

function correlationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isAuthEndpoint(input: RequestInfo | URL): boolean {
  return requestUrl(input).includes(`${API_BASE}/auth/`);
}

function isAccountSetupEndpoint(input: RequestInfo | URL): boolean {
  const url = requestUrl(input);
  return url.includes(`${API_BASE}/auth/`) || url.includes(`${API_BASE}/account/`);
}

const SETUP_RELOAD_KEY = "proctoring.setupReloadAt";
const SETUP_RELOAD_GUARD_MS = 30_000;

/** At most one automatic restart per 30 s (misconfigured replicas must not loop). */
function reloadAllowed(): boolean {
  try {
    const last = Number(sessionStorage.getItem(SETUP_RELOAD_KEY) ?? 0);
    if (Date.now() - last < SETUP_RELOAD_GUARD_MS) return false;
    sessionStorage.setItem(SETUP_RELOAD_KEY, String(Date.now()));
  } catch {
    /* no storage: still restart once */
  }
  return true;
}

/** 403 PASSWORD_CHANGE_REQUIRED / MFA_ENROLLMENT_REQUIRED / FACE_ENROLLMENT_REQUIRED outside the setup screens: the
 * account state changed under a running app — restart it into the setup flow. */
async function detectAccountSetup(response: Response): Promise<void> {
  try {
    const body = (await response.clone().json()) as ErrorBody;
    const code = messageFromDetail(body.detail, response.status).code;
    if (code && SETUP_CODES.has(code)) {
      setupRequired = code as AccountSetup;
      if (reloadAllowed()) reloadPage();
    }
  } catch {
    /* not a JSON error body */
  }
}

/**
 * Drop-in `fetch` that adds `Authorization` and `X-Correlation-Id`, refreshes the
 * token once on 401 and retries the request once. Pass URLs + init (not a
 * consumed `Request` with a stream body) so that the retry can resend the body.
 */
export const apiFetch: typeof fetch = async (input, init) => {
  const send = async (): Promise<Response> => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
    else headers.delete("Authorization");
    if (!headers.has("X-Correlation-Id")) headers.set("X-Correlation-Id", correlationId());
    return fetch(input, withTimeout({ ...init, headers }));
  };

  const first = await send();
  if (first.status === 403 && !isAccountSetupEndpoint(input)) await detectAccountSetup(first);
  if (first.status !== 401 || isAuthEndpoint(input)) return first;

  const refreshed = await refreshAccessToken(); // network failure propagates as ApiError(0)
  if (!refreshed) return first;
  const second = await send();
  if (second.status === 401) clearAccess(); // a freshly issued token was rejected
  return second;
};

async function send(path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  if (typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  let response: Response;
  try {
    response = await apiFetch(`${API_BASE}${path}`, { ...init, headers });
  } catch (cause) {
    if (cause instanceof ApiError) throw cause;
    if (isAbortError(cause)) throw cause;
    throw networkError(cause);
  }
  if (!response.ok) throw await toApiError(response);
  return response;
}

async function parseBody<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** JSON helper on top of `apiFetch`. Throws `ApiError` (status 0 = network/timeout). */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  return parseBody<T>(await send(path, init));
}

/** Like `api`, plus response headers (e.g. `X-Total-Count` of paginated lists). */
export async function apiWithHeaders<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ data: T; headers: Headers }> {
  const response = await send(path, init);
  return { data: await parseBody<T>(response), headers: response.headers };
}

// ---------------------------------------------------------------------------
// auth facade
// ---------------------------------------------------------------------------

async function postAuth(path: string, body: unknown): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: timeoutSignal(DEFAULT_TIMEOUT_MS),
    });
  } catch (cause) {
    throw networkError(cause);
  }
  if (!response.ok) throw await toApiError(response);
  return response;
}

function acceptTokens(tokens: TokenResponse, response?: Response): LoginResult {
  clearPendingLogout();
  setAccess(tokens, response);
  // План, P0-03: при входе на origin LOCAL_ONLY фоновые операции прежних версий исключаются.
  void isolateLocalOrigin();
  broadcastAuth({ type: "login", sub: accessSubject });
  return { status: "authenticated", setupRequired };
}

/** Repeats a logout that could not reach the server before (shared computers). */
async function flushPendingLogout(): Promise<"done" | "offline"> {
  try {
    const response = await fetch(`${API_BASE}/auth/logout`, {
      method: "POST",
      credentials: "include",
      headers: { "X-Requested-With": "XMLHttpRequest" },
      signal: timeoutSignal(DEFAULT_TIMEOUT_MS),
    });
    if (response.status >= 500) return "offline";
  } catch {
    return "offline";
  }
  clearPendingLogout();
  return "done";
}

async function handleLoginResponse(response: Response): Promise<LoginResult> {
  const body = (await response.json()) as TokenResponse | MfaChallengeBody;
  if ("mfa_required" in body && body.mfa_required) {
    return {
      status: "mfa_required",
      mfaToken: body.mfa_token,
      ...(body.email_challenge ? { emailChallenge: true } : {}),
      expiresInMs: (body.expires_in ?? 300) * 1000,
    };
  }
  return acceptTokens(body as TokenResponse, response);
}

export const auth = {
  /** Step 1: password. With MFA enabled the server asks for a code (no tokens yet). */
  async login(organizationSlug: string, email: string, password: string, devAdmin = false): Promise<LoginResult> {
    const response = await postAuth("/auth/login", {
      organization_slug: organizationSlug.trim(),
      ...(devAdmin ? { dev_admin: true } : {}),
      email: email.trim(),
      password,
    });
    return handleLoginResponse(response);
  },

  async devLogin(role: string): Promise<LoginResult> {
    if (import.meta.env.VITE_DEV_INSTANCE !== "true") throw new Error("DEV only");
    return handleLoginResponse(await postAuth("/auth/dev-login", { role }));
  },

  /**
   * Вход по одноразовой ссылке LMS (`#lms_launch=…`, lib/lmsLaunch.ts): сессия как после входа,
   * плюс назначение, которое открыть, и адрес возврата в курс.
   */
  async launch(token: string): Promise<LoginResult & { assignmentId: string; returnUrl: string | null }> {
    const response = await postAuth("/auth/lms/launch", { token });
    const body = (await response.json()) as TokenResponse & { assignment_id: string; return_url?: string | null };
    return { ...acceptTokens(body, response), assignmentId: body.assignment_id, returnUrl: body.return_url ?? null };
  },

  /** Step 2: authenticator code or one-time recovery code. */
  async sendEmailCode(mfaToken: string, email: string): Promise<void> {
    await postAuth("/auth/mfa/email", { mfa_token: mfaToken, email: email.trim() });
  },
  async verifyMfa(mfaToken: string, code: string): Promise<LoginResult> {
    const response = await postAuth("/auth/mfa/verify", { mfa_token: mfaToken, code: code.trim() });
    return acceptTokens((await response.json()) as TokenResponse, response);
  },

  /**
   * Own password change: the server returns new tokens and ends the other sessions.
   * `currentPassword` is null only for the forced change of a temporary password right after sign-in.
   */
  async changePassword(currentPassword: string | null, newPassword: string): Promise<LoginResult> {
    const tokens = await api<TokenResponse>("/account/password", {
      method: "POST",
      body: JSON.stringify(
        currentPassword === null ? { new_password: newPassword } : { current_password: currentPassword, new_password: newPassword },
      ),
    });
    return acceptTokens(tokens);
  },

  /** App start: repeat a pending logout, then restore the session from the cookie. */
  async restore(): Promise<RestoreResult> {
    if (hasPendingLogout()) {
      return (await flushPendingLogout()) === "offline" ? "offline" : "unauthenticated";
    }
    if (!hasSessionMarker()) return "unauthenticated";
    try {
      if (!(await refreshAccessToken())) return "unauthenticated";
      // Unfinished account setup: the login screen continues with the setup steps.
      return setupRequired ? "unauthenticated" : "authenticated";
    } catch (error) {
      // Offline, timeout, 5xx or 429 → retry screen, never the login form.
      if (isTransient(error)) return "offline";
      return "unauthenticated";
    }
  },

  async logout(): Promise<void> {
    const headers: Record<string, string> = { "X-Requested-With": "XMLHttpRequest" };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    broadcastAuth({ type: "logout" });
    try {
      const response = await fetch(`${API_BASE}/auth/logout`, {
        method: "POST",
        credentials: "include",
        headers,
        signal: timeoutSignal(DEFAULT_TIMEOUT_MS),
      });
      if (response.status >= 500) rememberPendingLogout();
      else clearPendingLogout();
    } catch {
      // Offline: the cookie is HttpOnly, only the server can drop it — retry on next start.
      rememberPendingLogout();
    } finally {
      clearAccess();
    }
  },

  /** Clears local auth state without contacting the server (e.g. after a rejected refresh). */
  clear(): void {
    clearAccess();
  },

  getAccessToken(): string | null {
    return accessToken;
  },

  getAccessExpiresAt(): number {
    return accessExpiresAt;
  },

  isAuthenticated(): boolean {
    return accessToken !== null;
  },

  /** Unfinished account setup of the signed-in user (temporary password, required MFA, reference face photo). */
  pendingSetup(): AccountSetup | null {
    return accessToken !== null ? setupRequired : null;
  },

  /** Called after the setup step completed without new tokens (MFA enabled, face photo saved). */
  setPendingSetup(value: AccountSetup | null): void {
    setupRequired = value;
  },

  /** Subscribe to authenticated/unauthenticated transitions. Returns an unsubscribe. */
  onChange(listener: AuthListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
