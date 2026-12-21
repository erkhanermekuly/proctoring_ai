import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { resetServerClock } from "./clock";
import type { ClientEvent } from "./events";
import {
  LOCAL_MODEL_VERSIONS,
  LocalOutboxRateLimitedError,
  LocalPolicyLostError,
  clearLocalSession,
  enqueueLocalEvent,
  fetchLocalSyncState,
  pendingLocalEvents,
  resetLocalOutboxState,
  syncLocalOutbox,
} from "./localEventOutbox";

const STARTED = Date.parse("2026-12-19T10:00:00.000Z");
const WIRE_KEYS = ["client_id", "duration_ms", "event_type", "model_version", "offset_ms", "policy_version", "seq"];
let counter = 0;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function syncState(extra: Record<string, unknown> = {}) {
  return {
    status: "IN_PROGRESS",
    server_time: new Date().toISOString(),
    started_at: new Date(STARTED).toISOString(),
    last_confirmed_event_sequence: 0,
    processing_profile: "LOCAL_ONLY",
    policy_version: "local-1",
    config_hash: "a".repeat(64),
    ...extra,
  };
}

function phone(offsetMs: number, durationMs = 1_500): ClientEvent {
  return {
    event_type: "PHONE_DETECTED",
    source: "client_ai",
    started_at: new Date(STARTED + offsetMs).toISOString(),
    ended_at: new Date(STARTED + offsetMs + durationMs).toISOString(),
    severity: "high",
    confidence: 0.93,
    quality_score: 0.8,
    model_version: "mediapipe-efficientdet-lite0-f16@4b591000",
    payload: { label: "phone", similarity: 0.12, note: "free text must never leave the device" },
  };
}

/** Server double: sync-state plus the event endpoint driven by `reply`. */
function server(reply: (wire: Record<string, unknown>, call: number) => Response, state = syncState()) {
  const sent: Record<string, unknown>[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/sync-state")) return json(state);
    const wire = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(wire);
    return reply(wire, sent.length);
  });
  return { fetcher: fetcher as unknown as typeof fetch, sent };
}

describe("LOCAL_ONLY event outbox", () => {
  beforeEach(() => {
    resetLocalOutboxState();
    resetServerClock();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(STARTED + 60_000);
    counter += 1;
  });

  const session = () => `local-${counter}`;

  it("sends exactly the closed schema and nothing from the detector payload", async () => {
    await enqueueLocalEvent(session(), phone(42_000));
    const { fetcher, sent } = server((wire) => json({ accepted: 1, last_confirmed_sequence: wire.seq, server_time: new Date().toISOString() }));
    expect(await syncLocalOutbox(session(), "/api/v1", fetcher)).toBe(1);
    expect(sent).toEqual([
      {
        client_id: "evt-1",
        seq: 1,
        event_type: "PHONE_DETECTED",
        offset_ms: 42_000,
        duration_ms: 1_500,
        model_version: "obj-1",
        policy_version: "local-1",
      },
    ]);
    expect(Object.keys(sent[0]).sort()).toEqual(WIRE_KEYS);
    expect(JSON.stringify(sent)).not.toMatch(/similarity|confidence|payload|free text|mediapipe/);
  });

  it("keeps only unconfirmed events in IndexedDB", async () => {
    await enqueueLocalEvent(session(), phone(1_000));
    await enqueueLocalEvent(session(), { ...phone(2_000), event_type: "TAB_HIDDEN", ended_at: null });
    const stored = await pendingLocalEvents(session());
    expect(stored.map((event) => Object.keys(event).sort())).toEqual([
      ["duration_ms", "event_type", "local_started_ms", "seq", "sessionId"],
      ["duration_ms", "event_type", "local_started_ms", "seq", "sessionId"],
    ]);
    const { fetcher, sent } = server((wire, call) => (call === 1 ? json({ accepted: 1, last_confirmed_sequence: wire.seq }) : json({}, 503)));
    await expect(syncLocalOutbox(session(), "/api/v1", fetcher)).rejects.toThrow("503");
    expect(sent.map((wire) => wire.seq)).toEqual([1, 2]);
    // The acknowledged event is gone; the unconfirmed one stays with its frozen offset.
    expect((await pendingLocalEvents(session())).map((event) => [event.seq, event.offset_ms])).toEqual([[2, 2_000]]);
  });

  it("repeats an unconfirmed event byte for byte", async () => {
    await enqueueLocalEvent(session(), phone(5_000));
    const bodies: string[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/sync-state")) return json(syncState());
      bodies.push(String(init?.body));
      if (bodies.length === 1) throw new TypeError("network down");
      return json({ accepted: 0, last_confirmed_sequence: 1 });
    }) as unknown as typeof fetch;
    await expect(syncLocalOutbox(session(), "/api/v1", fetcher)).rejects.toThrow("network down");
    vi.setSystemTime(STARTED + 600_000);
    expect(await syncLocalOutbox(session(), "/api/v1", fetcher)).toBe(1);
    expect(bodies[1]).toBe(bodies[0]);
    expect(await pendingLocalEvents(session())).toEqual([]);
  });

  it("renumbers the queue after a sequence conflict", async () => {
    await enqueueLocalEvent(session(), phone(1_000));
    await enqueueLocalEvent(session(), phone(2_000));
    const { fetcher, sent } = server((wire, call) =>
      call === 1
        ? json({ detail: { code: "EVENT_SEQUENCE_CONFLICT", last_confirmed_sequence: 7 } }, 409)
        : json({ accepted: 1, last_confirmed_sequence: wire.seq }),
    );
    expect(await syncLocalOutbox(session(), "/api/v1", fetcher)).toBe(9);
    expect(sent.map((wire) => [wire.seq, wire.client_id])).toEqual([
      [1, "evt-1"],
      [8, "evt-8"],
      [9, "evt-9"],
    ]);
    expect((await enqueueLocalEvent(session(), phone(3_000))).seq).toBe(10);
  });

  it("drops an event the server can never accept without keeping a copy", async () => {
    await enqueueLocalEvent(session(), phone(1_000));
    await enqueueLocalEvent(session(), { ...phone(2_000), event_type: "TAB_HIDDEN" });
    const { fetcher, sent } = server((wire) =>
      wire.event_type === "PHONE_DETECTED"
        ? json({ detail: { code: "EVENT_DETECTOR_DISABLED" } }, 422)
        : json({ accepted: 1, last_confirmed_sequence: wire.seq }),
    );
    expect(await syncLocalOutbox(session(), "/api/v1", fetcher)).toBe(2);
    expect(sent).toHaveLength(2);
    expect(await pendingLocalEvents(session())).toEqual([]);
  });

  it("recomputes the offset once when the device clock was wrong", async () => {
    await enqueueLocalEvent(session(), phone(30_000));
    const { fetcher, sent } = server((wire, call) =>
      call === 1
        ? // The server clock is 20 s behind the device clock.
          json({ detail: { code: "EVENT_TIMESTAMP_OUT_OF_RANGE", server_time: new Date(Date.now() - 20_000).toISOString() } }, 422)
        : json({ accepted: 1, last_confirmed_sequence: wire.seq }),
    );
    expect(await syncLocalOutbox(session(), "/api/v1", fetcher)).toBe(1);
    expect(sent.map((wire) => wire.offset_ms)).toEqual([30_000, 10_000]);
  });

  it("stops when the attempt no longer follows the local policy", async () => {
    await enqueueLocalEvent(session(), phone(1_000));
    const refused = server(() => json({ detail: { code: "LOCAL_EVENT_REQUIRED" } }, 422));
    await expect(syncLocalOutbox(session(), "/api/v1", refused.fetcher)).rejects.toBeInstanceOf(LocalPolicyLostError);
    expect(await pendingLocalEvents(session())).toHaveLength(1);
    resetLocalOutboxState();
    const other = server(() => json({ accepted: 1 }), syncState({ processing_profile: "SERVER_ASSISTED", policy_version: "server-1" }));
    await expect(syncLocalOutbox(session(), "/api/v1", other.fetcher)).rejects.toBeInstanceOf(LocalPolicyLostError);
    expect(other.sent).toEqual([]);
  });

  it("sends HYBRID_IDENTITY events with the attempt's own version", async () => {
    await enqueueLocalEvent(session(), phone(2_000));
    const hybrid = syncState({ processing_profile: "HYBRID_IDENTITY", policy_version: "hybrid-1" });
    const { fetcher, sent } = server((wire) => json({ accepted: 1, last_confirmed_sequence: wire.seq }), hybrid);
    expect(await syncLocalOutbox(session(), "/api/v1", fetcher)).toBe(1);
    expect(sent.map((wire) => wire.policy_version)).toEqual(["hybrid-1"]);
    resetLocalOutboxState();
    // A version that does not belong to the profile is a lost policy: nothing is sent.
    await enqueueLocalEvent(session(), phone(3_000));
    const mixed = server(() => json({ accepted: 1 }), syncState({ processing_profile: "HYBRID_IDENTITY", policy_version: "local-1" }));
    await expect(syncLocalOutbox(session(), "/api/v1", mixed.fetcher)).rejects.toBeInstanceOf(LocalPolicyLostError);
    expect(mixed.sent).toEqual([]);
  });

  it("does not send before the attempt has started", async () => {
    await enqueueLocalEvent(session(), phone(1_000));
    const { fetcher, sent } = server(() => json({ accepted: 1 }), syncState({ started_at: null }));
    expect(await syncLocalOutbox(session(), "/api/v1", fetcher)).toBe(0);
    expect(sent).toEqual([]);
  });

  it("honours rate limits and aligns numbering with the server", async () => {
    await enqueueLocalEvent(session(), phone(1_000));
    const limited = server(() => json({}, 429, { "Retry-After": "3" }));
    await expect(syncLocalOutbox(session(), "/api/v1", limited.fetcher)).rejects.toBeInstanceOf(LocalOutboxRateLimitedError);
    await expect(syncLocalOutbox(session(), "/api/v1", limited.fetcher)).rejects.toBeInstanceOf(LocalOutboxRateLimitedError);
    expect(limited.sent).toHaveLength(1);
    // A resumed tab: the server already confirmed 12 events of this attempt.
    resetLocalOutboxState();
    const resumed = server(() => json({ accepted: 1 }), syncState({ last_confirmed_event_sequence: 12 }));
    await fetchLocalSyncState(session(), "/api/v1", resumed.fetcher);
    expect(await pendingLocalEvents(session())).toEqual([]);
    expect((await enqueueLocalEvent(session(), phone(2_000))).seq).toBe(13);
  });

  it("clamps offsets and durations to the schema ranges and clears a finished session", async () => {
    await enqueueLocalEvent(session(), phone(-5_000, 200_000_000));
    const { fetcher, sent } = server((wire) => json({ accepted: 1, last_confirmed_sequence: wire.seq }));
    await syncLocalOutbox(session(), "/api/v1", fetcher);
    expect(sent[0]).toMatchObject({ offset_ms: 0, duration_ms: 86_400_000 });
    await enqueueLocalEvent(session(), phone(1_000));
    await clearLocalSession(session());
    expect(await pendingLocalEvents(session())).toEqual([]);
    expect((await enqueueLocalEvent(session(), phone(1_000))).seq).toBe(1);
  });

  it("maps every event type to a catalogued detector version", () => {
    expect(new Set(Object.values(LOCAL_MODEL_VERSIONS))).toEqual(new Set(["browser-1", "face-1", "identity-1", "obj-1", "audio-1"]));
    expect(Object.keys(LOCAL_MODEL_VERSIONS)).toHaveLength(17);
  });
});
