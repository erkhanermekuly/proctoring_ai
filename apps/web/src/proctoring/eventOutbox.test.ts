import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import type { ClientEvent } from "./events";
import {
  alignSequence,
  enqueueEvent,
  pendingEvents,
  reconcileAfterReconnect,
  syncEventOutbox,
} from "./eventOutbox";

const base: ClientEvent = {
  event_type: "TAB_HIDDEN",
  source: "browser",
  started_at: new Date().toISOString(),
  severity: "medium",
  payload: {},
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function sentSequences(init?: RequestInit): number[] {
  const sent = JSON.parse(String(init?.body)) as { events: { sequence_number: number }[] };
  return sent.events.map((event) => event.sequence_number);
}

describe("Sprint 11 event outbox", () => {
  it("persists monotonic events and clears only acknowledged sequences", async () => {
    const session = `session-${Date.now()}-ack`;
    expect((await enqueueEvent(session, base)).sequence_number).toBe(1);
    expect((await enqueueEvent(session, base)).sequence_number).toBe(2);
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(`/api/v1/sessions/${session}/events`);
      expect(sentSequences(init)).toEqual([1, 2]);
      const body = JSON.parse(String(init?.body)) as { events: Record<string, unknown>[] };
      expect(body.events[0]).not.toHaveProperty("sessionId");
      return json({ accepted: 2, last_confirmed_sequence: 1 });
    });
    expect(await syncEventOutbox(session, "/api/v1", fetcher as typeof fetch)).toBe(1);
    expect((await pendingEvents(session)).map((e) => e.sequence_number)).toEqual([2]);
  });

  it("aligns the local counter with the server without moving it backwards", async () => {
    const session = `session-${Date.now()}-align`;
    expect(await alignSequence(session, 10)).toBe(11);
    expect((await enqueueEvent(session, base)).sequence_number).toBe(11);
    expect(await alignSequence(session, 3)).toBe(12);
    expect((await enqueueEvent(session, base)).sequence_number).toBe(12);
  });

  it("renumbers pending events after EVENT_SEQUENCE_CONFLICT and retries once", async () => {
    const session = `session-${Date.now()}-conflict`;
    await enqueueEvent(session, base);
    await enqueueEvent(session, base);
    const batches: number[][] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      batches.push(sentSequences(init));
      if (batches.length === 1) {
        return json({ detail: { code: "EVENT_SEQUENCE_CONFLICT", last_confirmed_sequence: 5 } }, 409);
      }
      return json({ accepted: 2, last_confirmed_sequence: 7 });
    });
    expect(await syncEventOutbox(session, "/api/v1", fetcher as typeof fetch)).toBe(7);
    expect(batches).toEqual([[1, 2], [6, 7]]);
    expect(await pendingEvents(session)).toHaveLength(0);
    expect((await enqueueEvent(session, base)).sequence_number).toBe(8);
  });

  it("does not retry other 409 responses and keeps the queue", async () => {
    const session = `session-${Date.now()}-409`;
    await enqueueEvent(session, base);
    const fetcher = vi.fn(async () => json({ detail: "Session is not accepting events" }, 409));
    await expect(syncEventOutbox(session, "/api/v1", fetcher as typeof fetch)).rejects.toThrow("409");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await pendingEvents(session)).toHaveLength(1);
  });

  it("shares one in-flight sync per session", async () => {
    const session = `session-${Date.now()}-parallel`;
    await enqueueEvent(session, base);
    const fetcher = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return json({ accepted: 1, last_confirmed_sequence: 1 });
    });
    const [first, second] = await Promise.all([
      syncEventOutbox(session, "/api/v1", fetcher as typeof fetch),
      syncEventOutbox(session, "/api/v1", fetcher as typeof fetch),
    ]);
    expect(first).toBe(1);
    expect(second).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reconciles after reconnect: acknowledges, aligns and drains the queue", async () => {
    const session = `session-${Date.now()}-reconcile`;
    await enqueueEvent(session, base);
    await enqueueEvent(session, base);
    await enqueueEvent(session, base);
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/sync-state")) {
        return json({
          status: "IN_PROGRESS",
          server_time: "2026-09-29T10:00:00Z",
          server_deadline: "2026-09-29T11:00:00Z",
          last_confirmed_event_sequence: 1,
          answer_versions: { q1: 2 },
        });
      }
      const sequences = sentSequences(init);
      expect(sequences).toEqual([2, 3]);
      return json({ accepted: 2, last_confirmed_sequence: 3 });
    });
    const outcome = await reconcileAfterReconnect(session, "/api/v1", fetcher as typeof fetch, { backoffMs: 0 });
    expect(outcome).toEqual({
      lastSequence: 3,
      serverDeadline: "2026-09-29T11:00:00Z",
      serverTime: "2026-09-29T10:00:00Z",
      status: "IN_PROGRESS",
      answerVersions: { q1: 2 },
    });
    expect(await pendingEvents(session)).toHaveLength(0);
    expect((await enqueueEvent(session, base)).sequence_number).toBe(4);
  });

  it("stops reconcile after the iteration limit when the server never confirms", async () => {
    const session = `session-${Date.now()}-bounded`;
    await enqueueEvent(session, base);
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/sync-state")) return json({ last_confirmed_event_sequence: 0 });
      return json({ accepted: 0, last_confirmed_sequence: 0 });
    });
    const sleep = vi.fn(async () => undefined);
    const outcome = await reconcileAfterReconnect(session, "/api/v1", fetcher as typeof fetch, {
      maxIterations: 3,
      sleep,
    });
    expect(outcome.lastSequence).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(await pendingEvents(session)).toHaveLength(1);
  });
  it("quarantines a disabled AI signal and still delivers browser events", async () => {
    const session = `session-${Date.now()}-disabled-ai`;
    await enqueueEvent(session, { ...base, event_type: "PHONE_DETECTED", source: "client_ai" });
    await enqueueEvent(session, base);
    const batches: number[][] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      batches.push(sentSequences(init));
      return batches.length === 1
        ? json({ detail: { code: "EVENT_DETECTOR_DISABLED", sequence_numbers: [1] } }, 422)
        : json({ accepted: 1, last_confirmed_sequence: 2 });
    });
    expect(await syncEventOutbox(session, "/api/v1", fetcher as typeof fetch)).toBe(2);
    expect(batches).toEqual([[1, 2], [2]]);
    expect(await pendingEvents(session)).toHaveLength(0);
    expect((await enqueueEvent(session, base)).sequence_number).toBe(3);
  });

});
