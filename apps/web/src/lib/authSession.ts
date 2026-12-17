/**
 * Browser-side helpers of the auth layer (api.ts): the session marker cookie, a logout
 * that could not reach the server, the cross-tab channel and the token subject.
 *
 * Nothing here holds secrets: the refresh token stays in the HttpOnly cookie and the access
 * token in api.ts memory.
 */

/** Non-HttpOnly marker (no secret) set by the server next to the refresh cookie. */
export const SESSION_MARKER_COOKIE = "proctoring_session";
const PENDING_LOGOUT_KEY = "proctoring.pendingLogout";
const AUTH_CHANNEL = "proctoring-auth";

export type AuthBroadcast = { type: "logout" } | { type: "login"; sub: string | null };

/**
 * `true` when the refresh cookie probably exists. Without it an anonymous page load would
 * call /auth/refresh only to receive 401. Outside a browser (tests) — always `true`.
 */
export function hasSessionMarker(): boolean {
  if (typeof document === "undefined" || typeof document.cookie !== "string") return true;
  return document.cookie.split(";").some((part) => part.trim() === `${SESSION_MARKER_COOKIE}=1`);
}

export function hasPendingLogout(): boolean {
  try {
    return localStorage.getItem(PENDING_LOGOUT_KEY) === "1";
  } catch {
    return false;
  }
}

/** Logout could not reach the server (offline): repeat it on the next start. */
export function rememberPendingLogout(): void {
  try {
    localStorage.setItem(PENDING_LOGOUT_KEY, "1");
  } catch {
    /* storage unavailable: the in-memory logout still happened */
  }
}

export function clearPendingLogout(): void {
  try {
    localStorage.removeItem(PENDING_LOGOUT_KEY);
  } catch {
    /* ignore */
  }
}

/** `sub` claim of a JWT without verification (the server remains the trust boundary). */
export function tokenSubject(token: string): string | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const claims = JSON.parse(atob(padded)) as { sub?: unknown };
    return typeof claims.sub === "string" ? claims.sub : null;
  } catch {
    return null;
  }
}

let channel: BroadcastChannel | null | undefined;
let handler: ((message: AuthBroadcast) => void) | null = null;

function authChannel(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  if (typeof BroadcastChannel === "undefined") {
    channel = null;
    return null;
  }
  try {
    channel = new BroadcastChannel(AUTH_CHANNEL);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const data = event.data as AuthBroadcast | null;
      if (data && (data.type === "logout" || data.type === "login")) handler?.(data);
    };
    // Node (tests) keeps the process alive for an open channel; browsers have no unref.
    (channel as unknown as { unref?: () => void }).unref?.();
  } catch {
    channel = null;
  }
  return channel;
}

/** Messages from other tabs of the same origin (logout, login of possibly another user). */
export function listenAuthBroadcast(listener: (message: AuthBroadcast) => void): void {
  handler = listener;
  authChannel();
}

export function broadcastAuth(message: AuthBroadcast): void {
  try {
    authChannel()?.postMessage(message);
  } catch {
    /* another tab simply will not be notified */
  }
}

export function reloadPage(): void {
  if (typeof window !== "undefined" && typeof window.location?.reload === "function") {
    window.location.reload();
  }
}
