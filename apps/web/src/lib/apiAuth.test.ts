import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { API_BASE, DEFAULT_TIMEOUT_MS, api, auth, requestTimeoutMs } from "../api";
import { tokenSubject } from "./authSession";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function jwt(sub: string): string {
  const payload = btoa(JSON.stringify({ sub, type: "access" })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `header.${payload}.signature`;
}

function tokens(access: string, extra: Record<string, unknown> = {}): Response {
  return json({
    access_token: access,
    token_type: "bearer",
    expires_in: 900,
    access_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    ...extra,
  });
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

class MemoryStorage {
  private data = new Map<string, string>();
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
}

beforeEach(() => {
  auth.clear();
  vi.stubGlobal("localStorage", new MemoryStorage());
});

afterEach(() => {
  auth.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("token lifetime", () => {
  it("schedules the refresh from expires_in, not from a skewed local clock", async () => {
    vi.useFakeTimers();
    // The server says the token expires in 15 minutes but the client clock is 3 minutes ahead:
    // the absolute access_expires_at would look like 12 minutes.
    const skewed = new Date(Date.now() + 12 * 60_000).toISOString();
    let refreshes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (urlOf(input).endsWith("/auth/refresh")) {
          refreshes += 1;
          return tokens("next");
        }
        return json({ access_token: "first", token_type: "bearer", expires_in: 900, access_expires_at: skewed });
      }),
    );
    await auth.login("uni", "user@example.edu", "secret-password");
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(refreshes).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 5_000);
    expect(refreshes).toBe(1);
  });
});

describe("login with MFA", () => {
  it("returns the challenge without tokens and signs in after verification", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = urlOf(input);
      if (url.endsWith("/auth/login")) {
        return json({ mfa_required: true, mfa_token: "mfa-token", mfa_expires_at: new Date().toISOString(), expires_in: 300 });
      }
      if (url.endsWith("/auth/mfa/verify")) return tokens(jwt("user-1"), { setup_required: null });
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const first = await auth.login("uni", "admin@example.edu", "secret-password");
    expect(first).toEqual({ status: "mfa_required", mfaToken: "mfa-token", expiresInMs: 300_000 });
    expect(auth.isAuthenticated()).toBe(false);
    const second = await auth.verifyMfa("mfa-token", " 123456 ");
    expect(second.status).toBe("authenticated");
    expect(auth.isAuthenticated()).toBe(true);
    const verifyCall = fetchMock.mock.calls.find(([input]) => urlOf(input).endsWith("/auth/mfa/verify"));
    expect(JSON.parse(String(verifyCall?.[1]?.body))).toEqual({ mfa_token: "mfa-token", code: "123456" });
  });
});

describe("restore", () => {
  it("shows the retry screen (offline) on 5xx instead of the login form", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ detail: "boom" }, 503)));
    expect(await auth.restore()).toBe("offline");
    vi.stubGlobal("fetch", vi.fn(async () => json({ detail: { code: "RATE_LIMITED" } }, 429)));
    expect(await auth.restore()).toBe("offline");
  });

  it("keeps the token but reports unfinished account setup", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => tokens(jwt("user-2"), { setup_required: "PASSWORD_CHANGE_REQUIRED" })));
    expect(await auth.restore()).toBe("unauthenticated");
    expect(auth.isAuthenticated()).toBe(true);
    expect(auth.pendingSetup()).toBe("PASSWORD_CHANGE_REQUIRED");
  });

  it("repeats a logout that could not reach the server before restoring", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    await auth.logout();
    expect(localStorage.getItem("proctoring.pendingLogout")).toBe("1");
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        calls.push(urlOf(input));
        return new Response(null, { status: 204 });
      }),
    );
    expect(await auth.restore()).toBe("unauthenticated");
    expect(calls).toEqual([`${API_BASE}/auth/logout`]);
    expect(localStorage.getItem("proctoring.pendingLogout")).toBeNull();
  });

  it("skips the refresh call when the session marker cookie is absent", async () => {
    const fetchMock = vi.fn(async () => tokens("unused"));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("document", { cookie: "other=1" });
    expect(await auth.restore()).toBe("unauthenticated");
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubGlobal("document", { cookie: "a=b; proctoring_session=1" });
    expect(await auth.restore()).toBe("authenticated");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("user switch", () => {
  it("reloads the page when the refreshed token belongs to another user", async () => {
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    vi.stubGlobal("fetch", vi.fn(async () => tokens(jwt("user-a"))));
    await auth.login("uni", "a@example.edu", "secret-password");
    expect(reload).not.toHaveBeenCalled();
    vi.stubGlobal("fetch", vi.fn(async () => tokens(jwt("user-b"))));
    expect(await auth.restore()).toBe("authenticated");
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("timeouts", () => {
  it("adds a default timeout unless the caller passes a signal", async () => {
    const seen: Array<AbortSignal | null | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init?.signal);
        return tokens("t");
      }),
    );
    await auth.login("uni", "a@example.edu", "secret-password");
    expect(seen[0]).toBeInstanceOf(AbortSignal);
    expect(requestTimeoutMs({ body: "{}" })).toBe(DEFAULT_TIMEOUT_MS + 1);
    expect(requestTimeoutMs({ body: new Uint8Array(64 * 1024 * 10) })).toBe(DEFAULT_TIMEOUT_MS + 10_000);
    expect(requestTimeoutMs({ body: new Uint8Array(1024 * 1024 * 1024) })).toBe(30 * 60_000);
  });
});

describe("tokenSubject", () => {
  it("reads sub from a JWT payload and tolerates garbage", () => {
    expect(tokenSubject(jwt("user-42"))).toBe("user-42");
    expect(tokenSubject("not-a-jwt")).toBeNull();
    expect(tokenSubject("a.%%%.c")).toBeNull();
  });
});

describe("account setup required mid-session", () => {
  it("restarts the app once into the setup flow on 403 MFA_ENROLLMENT_REQUIRED", async () => {
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    vi.stubGlobal("sessionStorage", new MemoryStorage());
    vi.stubGlobal("fetch", vi.fn(async () => tokens(jwt("admin-1"))));
    await auth.login("uni", "admin@example.edu", "secret-password");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ detail: { code: "MFA_ENROLLMENT_REQUIRED", message: "x" } }, 403)),
    );
    await expect(api("/admin/users")).rejects.toMatchObject({ status: 403, code: "MFA_ENROLLMENT_REQUIRED" });
    await expect(api("/admin/users")).rejects.toMatchObject({ status: 403 });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(auth.pendingSetup()).toBe("MFA_ENROLLMENT_REQUIRED");
    // Account endpoints never trigger the restart (they are the setup flow itself).
    await expect(api("/account/mfa")).rejects.toMatchObject({ status: 403 });
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
