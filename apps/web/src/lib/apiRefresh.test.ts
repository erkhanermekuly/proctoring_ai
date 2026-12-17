import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { API_BASE, ApiError, api, auth } from "../api";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function tokens(access: string): Response {
  return json({
    access_token: access,
    token_type: "bearer",
    access_expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  });
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function authHeader(init?: RequestInit): string | null {
  return new Headers(init?.headers).get("Authorization");
}

beforeEach(async () => {
  vi.useFakeTimers();
  auth.clear();
  // Log in with a stale token so that protected calls must refresh.
  vi.stubGlobal("fetch", vi.fn(async () => tokens("stale")));
  await auth.login("uni", "student@example.edu", "secret-password");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("token refresh", () => {
  it("performs a single refresh for concurrent 401s and retries each request once", async () => {
    let refreshCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      if (url === `${API_BASE}/auth/refresh`) {
        refreshCalls += 1;
        expect(init?.credentials).toBe("include");
        expect(new Headers(init?.headers).get("X-Requested-With")).toBe("XMLHttpRequest");
        await new Promise((resolve) => setTimeout(resolve, 20));
        return tokens("fresh");
      }
      if (authHeader(init) === "Bearer fresh") return json({ ok: true, url });
      return json({ detail: "Token expired" }, 401);
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = Promise.all([api<{ ok: boolean }>("/me/assignments"), api<{ ok: boolean }>("/exams")]);
    await vi.advanceTimersByTimeAsync(50);
    const [first, second] = await pending;

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(refreshCalls).toBe(1);
    expect(auth.getAccessToken()).toBe("fresh");
    // 2 original requests + 1 refresh + 2 retries
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("does not log the user out when the refresh fails because of the network", async () => {
    const changes: boolean[] = [];
    const unsubscribe = auth.onChange((state) => changes.push(state));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (urlOf(input).endsWith("/auth/refresh")) throw new TypeError("Failed to fetch");
        return json({ detail: "Token expired" }, 401);
      }),
    );

    const error = await api("/exams").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
    expect((error as ApiError).isNetwork).toBe(true);
    expect(auth.isAuthenticated()).toBe(true);
    expect(changes).toEqual([]);
    unsubscribe();
  });

  it("clears the in-memory token and notifies when the refresh is rejected", async () => {
    const changes: boolean[] = [];
    const unsubscribe = auth.onChange((state) => changes.push(state));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (urlOf(input).endsWith("/auth/refresh")) return json({ detail: "Refresh revoked" }, 401);
        return json({ detail: "Token expired" }, 401);
      }),
    );

    const error = await api("/exams").catch((cause: unknown) => cause);
    expect((error as ApiError).status).toBe(401);
    expect(auth.isAuthenticated()).toBe(false);
    expect(changes).toEqual([false]);
    unsubscribe();
  });

  it("refreshes proactively before the access token expires", async () => {
    let refreshCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (urlOf(input).endsWith("/auth/refresh")) {
          refreshCalls += 1;
          return tokens("proactive");
        }
        return json({});
      }),
    );
    // Token lifetime is 15 minutes; the refresh is scheduled 60 s before expiry.
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    expect(refreshCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(refreshCalls).toBe(1);
    expect(auth.getAccessToken()).toBe("proactive");
  });
});
