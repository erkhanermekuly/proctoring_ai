import { beforeEach, describe, expect, it, vi } from "vitest";

const { api, apiFetch } = vi.hoisted(() => ({ api: vi.fn(), apiFetch: vi.fn() }));
vi.mock("../api", () => {
  class ApiError extends Error {
    isNetwork: boolean;
    constructor(
      readonly status: number,
      readonly code: string,
      readonly detail?: unknown,
    ) {
      super(code);
      this.isNetwork = status === 0;
    }
  }
  return {
    API_BASE: "/api/v1",
    ApiError,
    api,
    apiFetch,
    toApiError: async (response: Response) =>
      new ApiError(response.status, ((await response.json()) as { detail: { code: string } }).detail.code),
  };
});

import { ApiError } from "../api";
import { admissionExpired, challengeStale, needsStaff, requestHybridChallenge, submitHybridProbe } from "./hybridIdentity";

const probe = new Blob(["jpeg"], { type: "image/jpeg" });
const verdict = { outcome: "VERIFIED", attempts_left: 2, receipt_id: "r1", status: "READY" };
const ok = () => new Response(JSON.stringify(verdict));
const refuse = (status: number, code: string) => new Response(JSON.stringify({ detail: { code } }), { status });
const submit = (signal = new AbortController().signal) => submitHybridProbe("s1", "token", probe, signal, 0);

describe("server identity check of a hybrid attempt", () => {
  beforeEach(() => {
    api.mockReset();
    apiFetch.mockReset();
  });

  it("recognises an expired admission among refused starts", () => {
    const refused = (code: string, reason?: string) => Object.assign(Object.create(ApiError.prototype) as object, { status: 409, code, detail: { code, reason } });
    expect(admissionExpired(refused("IDENTITY_CHECK_REQUIRED", "ADMISSION_EXPIRED"))).toBe(true);
    expect(admissionExpired(refused("IDENTITY_CHECK_REQUIRED"))).toBe(false);
    expect(admissionExpired(refused("SESSION_NOT_READY", "ADMISSION_EXPIRED"))).toBe(false);
    expect(admissionExpired(new Error("offline"))).toBe(false);
  });

  it("asks for a challenge without sending any data", async () => {
    api.mockResolvedValue({ challenge: "token" });
    await requestHybridChallenge("s1");
    expect(api).toHaveBeenCalledWith("/sessions/s1/identity-hybrid/challenge", { method: "POST", signal: expect.any(AbortSignal) });
  });

  it("sends one picture with the one-time challenge", async () => {
    apiFetch.mockResolvedValue(ok());
    await expect(submit()).resolves.toEqual(verdict);
    expect(apiFetch).toHaveBeenCalledOnce();
    const [url, init] = apiFetch.mock.calls[0];
    expect(url).toBe("/api/v1/sessions/s1/identity-hybrid/verify");
    expect(init.body).toBe(probe);
    expect(init.headers).toEqual({
      "Content-Type": "image/jpeg",
      "X-Content-Sha256": expect.stringMatching(/^[0-9a-f]{64}$/),
      "X-Identity-Challenge": "token",
    });
  });

  it("repeats a lost answer with the same challenge and gets the decision already made", async () => {
    apiFetch
      .mockRejectedValueOnce(new TypeError("network"))
      .mockResolvedValueOnce(refuse(409, "IDENTITY_VERIFICATION_IN_PROGRESS"))
      .mockResolvedValueOnce(ok());
    await expect(submit()).resolves.toEqual(verdict);
    expect(new Set(apiFetch.mock.calls.map(([, init]) => init.headers["X-Identity-Challenge"]))).toEqual(new Set(["token"]));
  });

  it("does not repeat a refusal, stops after a few failures and after the step is closed", async () => {
    apiFetch.mockImplementation(async () => refuse(422, "IDENTITY_CHALLENGE_EXPIRED"));
    const stale = await submit().catch((error: unknown) => error);
    expect(challengeStale(stale)).toBe(true);
    expect(apiFetch).toHaveBeenCalledTimes(1);

    apiFetch.mockReset().mockRejectedValue(new TypeError("network"));
    await expect(submit()).rejects.toThrow("network");
    expect(apiFetch).toHaveBeenCalledTimes(4);

    apiFetch.mockClear();
    const closed = new AbortController();
    closed.abort();
    await expect(submit(closed.signal)).rejects.toBeDefined();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("hands the student over to a staff member when the server cannot check", async () => {
    const { ApiError } = await import("../api");
    const failure = (code: string) => new (ApiError as unknown as new (status: number, code: string) => Error)(409, code);
    expect(needsStaff(failure("IDENTITY_SERVER_CHECK_UNAVAILABLE"))).toBe(true);
    expect(needsStaff(failure("IDENTITY_ATTEMPTS_EXHAUSTED"))).toBe(true);
    expect(needsStaff(failure("SESSION_STATE_INVALID"))).toBe(false);
  });
});
