import { describe, expect, it } from "vitest";

import {
  applySyncResult,
  markRetrying,
  markSyncing,
  mergeRestored,
  resendBeforeSubmit,
  summarize,
  type Answers,
  type FlushResult,
} from "./autosaveState";
import type { PendingAnswer } from "./examCore";

const confirmed = (question_id: string, value: unknown, version: number) => ({
  question_id,
  value,
  version,
  server_timestamp: "2026-09-29T10:00:00Z",
});

function pending(questionId: string, value: unknown, extra: Partial<PendingAnswer> = {}): PendingAnswer {
  return {
    sessionId: "s",
    questionId,
    value,
    expectedVersion: 1,
    idempotencyKey: `k-${questionId}`,
    clientTimestamp: "2026-09-29T10:00:00Z",
    conflict: false,
    ...extra,
  };
}

describe("autosave state", () => {
  it("marks an answer synced only when the confirmed value is the one on screen (B1)", () => {
    let answers: Answers = {
      q1: { value: "A", version: 0, sync: "local" },
      q2: { value: "B-new", version: 0, sync: "local" },
    };
    answers = markSyncing(answers);
    expect(answers.q1.sync).toBe("syncing");
    // q2 was edited to "B-new" while PATCH("B-old") was in flight.
    answers = applySyncResult(answers, {
      confirmed: [confirmed("q1", "A", 1), confirmed("q2", "B-old", 1)],
      conflicts: [],
      rejected: [],
      remaining: 1,
    });
    expect(answers.q1).toEqual({ value: "A", version: 1, sync: "synced" });
    expect(answers.q2).toEqual({ value: "B-new", version: 1, sync: "local" });
    expect(summarize(answers, false)).toMatchObject({ ok: false, pending: 1 });
  });

  it("surfaces conflicts and rejections and counts them as not ok", () => {
    const answers = applySyncResult(
      { q1: { value: 1, version: 0, sync: "syncing" }, q2: { value: "x", version: 2, sync: "syncing" } },
      {
        confirmed: [],
        conflicts: [{ questionId: "q1", serverVersion: 3 }],
        rejected: [{ questionId: "q2", code: "ANSWER_INVALID", reason: "unknown_option" }],
        remaining: 0,
      },
    );
    expect(answers.q1).toMatchObject({ sync: "conflict", conflict: { serverVersion: 3 } });
    expect(answers.q2).toMatchObject({ sync: "rejected", error: { code: "ANSWER_INVALID", reason: "unknown_option" } });
    expect(summarize(answers, false)).toEqual({ ok: false, pending: 0, conflicts: 1, rejected: 1, network: false });
  });

  it("keeps queued answers retrying after a network failure", () => {
    const answers = markRetrying(markSyncing({ q1: { value: "A", version: 0, sync: "local" } }));
    expect(answers.q1.sync).toBe("retrying");
    expect(summarize(answers, true)).toMatchObject({ ok: false, pending: 1, network: true });
  });

  it("restores locally queued answers on resume without overwriting fresh edits (B11a)", () => {
    const merged = mergeRestored(
      {
        q1: { value: "server", version: 1, sync: "synced" },
        q2: { value: "typed now", version: 1, sync: "local" },
      },
      [
        pending("q1", "offline edit"),
        pending("q2", "older"),
        pending("q3", "x", { conflict: true, serverVersion: 4 }),
        pending("q4", "y", { error: "ANSWER_TOO_LARGE" }),
      ],
    );
    expect(merged.q1).toEqual({ value: "offline edit", version: 1, sync: "local" });
    expect(merged.q2.value).toBe("typed now");
    expect(merged.q3).toMatchObject({ sync: "conflict", conflict: { questionId: "q3", serverVersion: 4 } });
    expect(merged.q4).toMatchObject({ sync: "rejected", error: { code: "ANSWER_TOO_LARGE" } });
  });
});

describe("automatic submit", () => {
  const lost: FlushResult = { ok: false, pending: 1, conflicts: 0, rejected: 0, network: true };

  it("resends answers that did not reach the server while the server still accepts them", () => {
    expect(resendBeforeSubmit(lost, 10_000, 3_000, 1_000)).toBe(true);
    // Срок приёма вышел: сдаём то, что сохранено.
    expect(resendBeforeSubmit(lost, 10_000, 3_000, 7_000)).toBe(false);
  });

  it("submits at once when nothing is waiting for the network", () => {
    expect(resendBeforeSubmit({ ...lost, network: false, pending: 0, ok: true }, 10_000, 3_000, 0)).toBe(false);
    expect(resendBeforeSubmit({ ...lost, network: false, pending: 0, conflicts: 1 }, 10_000, 3_000, 0)).toBe(false);
    expect(resendBeforeSubmit(null, 10_000, 3_000, 0)).toBe(false);
  });
});
