import "fake-indexeddb/auto";
import { webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { enqueueEvent, OutboxRateLimitedError, pendingEvents, reconcileAfterReconnect, syncEventOutbox } from "./eventOutbox";
import { EvidenceUploadQueue } from "./evidenceUpload";

Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

afterEach(() => vi.useRealTimers());

describe("429 RATE_LIMITED handling", () => {
  it("keeps events queued and does not resend before Retry-After", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const session = `rate-${Date.now()}-events`;
    await enqueueEvent(session, { event_type: "TAB_HIDDEN", source: "browser", started_at: new Date().toISOString(), payload: {} });
    const limited = vi.fn(async () => json({ detail: { code: "RATE_LIMITED", message: "slow down" } }, 429, { "Retry-After": "20" }));

    const error = await syncEventOutbox(session, "/api/v1", limited as typeof fetch).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(OutboxRateLimitedError);
    expect((error as OutboxRateLimitedError).retryAfterMs).toBe(20_000);
    expect(await pendingEvents(session)).toHaveLength(1);

    // Пока окно Retry-After не истекло, сервер не опрашивается.
    vi.setSystemTime(1_010_000);
    await expect(syncEventOutbox(session, "/api/v1", limited as typeof fetch)).rejects.toBeInstanceOf(OutboxRateLimitedError);
    expect(limited).toHaveBeenCalledOnce();

    vi.setSystemTime(1_021_000);
    const accepted = vi.fn(async () => json({ accepted: 1, last_confirmed_sequence: 1, event_ids: { "1": "server-1" } }));
    expect(await syncEventOutbox(session, "/api/v1", accepted as typeof fetch)).toBe(1);
    expect(await pendingEvents(session)).toEqual([]);
  });

  it("returns the server state from reconcile even when event sync is rate limited", async () => {
    const session = `rate-${Date.now()}-reconcile`;
    await enqueueEvent(session, { event_type: "TAB_HIDDEN", source: "browser", started_at: new Date().toISOString(), payload: {} });
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/sync-state")) {
        return json({ status: "IN_PROGRESS", server_time: new Date().toISOString(), server_deadline: null, last_confirmed_event_sequence: 0, answer_versions: { q1: 3 } });
      }
      return json({ detail: { code: "RATE_LIMITED", message: "slow down" } }, 429, { "Retry-After": "5" });
    });
    const outcome = await reconcileAfterReconnect(session, "/api/v1", fetcher as typeof fetch, { backoffMs: 0 });
    expect(outcome).toMatchObject({ status: "IN_PROGRESS", answerVersions: { q1: 3 }, lastSequence: 0 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await pendingEvents(session)).toHaveLength(1);
  });

  it("delays an evidence job by Retry-After and stops the pass", async () => {
    const queue = new EvidenceUploadQueue();
    const session = `rate-${Date.now()}-evidence`;
    await queue.enqueue({ id: `${session}-1`, sessionId: session, payload: new Blob(["a"], { type: "video/webm" }) });
    await queue.enqueue({ id: `${session}-2`, sessionId: session, payload: new Blob(["b"], { type: "video/webm" }) });
    const limited = vi.fn(async () => {
      throw Object.assign(new Error("HTTP 429"), { status: 429, retryAfter: 30 });
    });
    expect(await queue.flush(limited, 50_000)).toBe(0);
    expect(limited).toHaveBeenCalledOnce();
    const jobs = (await queue.list()).filter((job) => job.sessionId === session);
    expect(jobs).toHaveLength(2);
    const retried = jobs.find((job) => job.attempts === 1);
    expect(retried?.nextAttemptAt).toBe(80_000);
    await queue.removeSession(session);
  });
});
