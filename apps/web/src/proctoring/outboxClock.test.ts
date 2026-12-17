import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetServerClock, syncServerClock } from "./clock";
import { confirmedEventIds, enqueueEvent, pendingEvents, quarantinedEvents, syncEventOutbox } from "./eventOutbox";
import type { ClientEvent } from "./events";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function sent(init?: RequestInit): Array<{ sequence_number: number; started_at: string }> {
  return (JSON.parse(String(init?.body)) as { events: Array<{ sequence_number: number; started_at: string }> }).events;
}

function event(startedAt: number): ClientEvent {
  return { event_type: "TAB_HIDDEN", source: "browser", started_at: new Date(startedAt).toISOString(), payload: {} };
}

afterEach(() => resetServerClock());

describe("event outbox and server time", () => {
  it("stamps events by the server clock when the local clock runs ahead", async () => {
    const session = `clock-${Date.now()}-ahead`;
    const local = Date.now();
    syncServerClock(new Date(local - 180_000).toISOString(), local);
    await enqueueEvent(session, event(local));
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const [wire] = sent(init);
      expect(Math.abs(Date.parse(wire.started_at) - (local - 180_000))).toBeLessThan(50);
      expect(wire).not.toHaveProperty("client_id");
      expect(wire).not.toHaveProperty("local_started_ms");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return json({ accepted: 1, last_confirmed_sequence: 1, event_ids: { "1": "server-event-1" } });
    });
    expect(await syncEventOutbox(session, "/api/v1", fetcher as typeof fetch)).toBe(1);
    const [queued] = await pendingEvents(session);
    expect(queued).toBeUndefined();
  });

  it("re-anchors on 422 EVENT_TIMESTAMP_OUT_OF_RANGE, then quarantines without blocking", async () => {
    const session = `clock-${Date.now()}-422`;
    const local = Date.now();
    const bad = await enqueueEvent(session, event(local));
    const good = await enqueueEvent(session, event(local));
    const batches: number[][] = [];
    const serverTime = new Date(local - 600_000).toISOString();
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const events = sent(init);
      batches.push(events.map((item) => item.sequence_number));
      if (events.some((item) => item.sequence_number === bad.sequence_number)) {
        return json(
          { detail: { code: "EVENT_TIMESTAMP_OUT_OF_RANGE", server_time: serverTime, sequence_numbers: [bad.sequence_number] } },
          422,
        );
      }
      return json({ accepted: events.length, last_confirmed_sequence: good.sequence_number, event_ids: { [String(good.sequence_number)]: "server-2" } });
    });
    expect(await syncEventOutbox(session, "/api/v1", fetcher as typeof fetch)).toBe(good.sequence_number);
    // 1) исходная пачка, 2) после перепривязки часов, 3) без события в карантине.
    expect(batches).toEqual([[1, 2], [1, 2], [2]]);
    expect(await pendingEvents(session)).toEqual([]);
    const quarantined = await quarantinedEvents(session);
    expect(quarantined.map((item) => item.reason)).toEqual(["EVENT_TIMESTAMP_OUT_OF_RANGE"]);
    const ids = await confirmedEventIds(session, [bad.client_id as string, good.client_id as string]);
    expect(ids.get(bad.client_id as string)).toBeNull();
    expect(ids.get(good.client_id as string)).toBe("server-2");
  });

  it("keeps an identical wire timestamp when a batch is retried", async () => {
    const session = `clock-${Date.now()}-retry`;
    const local = Date.now();
    syncServerClock(new Date(local).toISOString(), local);
    await enqueueEvent(session, event(local));
    const stamps: string[] = [];
    const failing = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      stamps.push(sent(init)[0].started_at);
      return json({ detail: "busy" }, 503);
    });
    await expect(syncEventOutbox(session, "/api/v1", failing as typeof fetch)).rejects.toThrow("503");
    syncServerClock(new Date(local + 5_000).toISOString(), local);
    await expect(syncEventOutbox(session, "/api/v1", failing as typeof fetch)).rejects.toThrow("503");
    expect(stamps[0]).toBe(stamps[1]);
  });
});
