import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";

import {
  ANSWER_TOO_LARGE,
  MAX_VALUE_BYTES,
  answerValueLimit,
  clearSessionAnswers,
  listPendingAnswers,
  rememberServerVersions,
  resolveConflict,
  saveAnswerLocally,
  setAnswerValueLimit,
  stableStringify,
  syncPendingAnswers,
} from "./offlineAnswers";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function confirmedResponse(questionId: string, value: unknown, version: number): Response {
  return json({ question_id: questionId, value, version, server_timestamp: "2026-09-29T10:00:00Z" });
}

function requestBody(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("crypto", { randomUUID });
});

describe("offline answer queue", () => {
  it("keeps an answer until the server confirms autosave", async () => {
    await saveAnswerLocally("session-1", "question-1", "answer", 0);

    const failedFetch = vi.fn().mockRejectedValue(new TypeError("offline"));
    await expect(syncPendingAnswers("session-1", "/api/v1", failedFetch)).rejects.toThrow("offline");
    expect(await listPendingAnswers("session-1")).toHaveLength(1);

    const successfulFetch = vi.fn().mockResolvedValue(confirmedResponse("question-1", "answer", 1));
    const { confirmed, conflicts } = await syncPendingAnswers("session-1", "/api/v1", successfulFetch);

    expect(confirmed[0].version).toBe(1);
    expect(conflicts).toEqual([]);
    expect(await listPendingAnswers("session-1")).toHaveLength(0);
    const body = requestBody(successfulFetch.mock.calls[0][1] as RequestInit);
    expect(body).toMatchObject({ question_id: "question-1", value: "answer", expected_version: 0 });
    expect(typeof body.idempotency_key).toBe("string");
  });

  it("stores one record per question and rotates the idempotency key only when the value changes", async () => {
    const first = await saveAnswerLocally("session-1", "question-1", { choice: "A", note: "x" }, 0);
    const same = await saveAnswerLocally("session-1", "question-1", { note: "x", choice: "A" }, 0);
    expect(same.idempotencyKey).toBe(first.idempotencyKey);

    const changed = await saveAnswerLocally("session-1", "question-1", { choice: "B" }, 0);
    expect(changed.idempotencyKey).not.toBe(first.idempotencyKey);

    const pending = await listPendingAnswers("session-1");
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ questionId: "question-1", value: { choice: "B" }, expectedVersion: 0, conflict: false });
  });

  it("marks a version conflict without blocking other questions", async () => {
    await saveAnswerLocally("session-1", "question-1", "stale", 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await saveAnswerLocally("session-1", "question-2", "fresh", 0);

    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = requestBody(init);
      if (body.question_id === "question-1") {
        return json({ detail: { code: "ANSWER_VERSION_CONFLICT", current_version: 3 } }, 409);
      }
      return confirmedResponse("question-2", "fresh", 1);
    });

    const outcome = await syncPendingAnswers("session-1", "/api/v1", fetcher as typeof fetch);
    expect(outcome.conflicts).toEqual([{ questionId: "question-1", currentVersion: 3 }]);
    expect(outcome.confirmed.map((item) => item.question_id)).toEqual(["question-2"]);

    const pending = await listPendingAnswers("session-1");
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ questionId: "question-1", conflict: true, serverVersion: 3 });

    // Конфликтная запись не отправляется повторно до разрешения.
    fetcher.mockClear();
    const again = await syncPendingAnswers("session-1", "/api/v1", fetcher as typeof fetch);
    expect(fetcher).not.toHaveBeenCalled();
    expect(again.conflicts).toEqual([{ questionId: "question-1", currentVersion: 3 }]);

    // Оставить локальный вариант: rebase на серверную версию и новый ключ.
    const oldKey = pending[0].idempotencyKey;
    await resolveConflict("session-1", "question-1", false, 3);
    const [rebased] = await listPendingAnswers("session-1");
    expect(rebased).toMatchObject({ expectedVersion: 3, conflict: false, value: "stale" });
    expect(rebased.idempotencyKey).not.toBe(oldKey);
    expect(rebased).not.toHaveProperty("serverVersion");

    const confirming = vi.fn().mockResolvedValue(confirmedResponse("question-1", "stale", 4));
    await syncPendingAnswers("session-1", "/api/v1", confirming);
    expect(requestBody(confirming.mock.calls[0][1] as RequestInit).expected_version).toBe(3);
    expect(await listPendingAnswers("session-1")).toHaveLength(0);
  });

  it("drops the local record when the server version is accepted", async () => {
    await saveAnswerLocally("session-1", "question-1", "mine", 0);
    await resolveConflict("session-1", "question-1", true, 2);
    expect(await listPendingAnswers("session-1")).toHaveLength(0);
  });

  it("records non-retryable 4xx errors, skips them until the value changes and stops on 5xx", async () => {
    await saveAnswerLocally("session-1", "question-1", "a", 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await saveAnswerLocally("session-1", "question-2", "b", 0);

    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = requestBody(init);
      if (body.question_id === "question-1") {
        return json({ detail: { code: "ANSWER_INVALID", message: "bad", reason: "unknown_option" } }, 422);
      }
      return confirmedResponse("question-2", "b", 1);
    });
    const outcome = await syncPendingAnswers("session-1", "/api/v1", fetcher as typeof fetch);
    expect(outcome.confirmed).toHaveLength(1);
    expect(outcome.rejected).toEqual([{ questionId: "question-1", code: "ANSWER_INVALID", reason: "unknown_option" }]);
    expect(outcome.remaining).toBe(0);
    const [errored] = await listPendingAnswers("session-1");
    expect(errored).toMatchObject({ questionId: "question-1", error: "ANSWER_INVALID", conflict: false });

    // Отклонённая запись не отправляется повторно, пока значение не изменится.
    const silent = vi.fn();
    const skipped = await syncPendingAnswers("session-1", "/api/v1", silent as unknown as typeof fetch);
    expect(silent).not.toHaveBeenCalled();
    expect(skipped.rejected).toHaveLength(1);

    await saveAnswerLocally("session-1", "question-1", "a2", 0);
    const failing = vi.fn(async () => json({ detail: "boom" }, 503));
    await expect(syncPendingAnswers("session-1", "/api/v1", failing as typeof fetch)).rejects.toThrow("503");
    const [kept] = await listPendingAnswers("session-1");
    expect(kept).toMatchObject({ value: "a2" });
    expect(kept).not.toHaveProperty("error");
  });

  it("keeps an edit made while the previous save was in flight (B1)", async () => {
    await saveAnswerLocally("session-1", "question-1", "A", 0);
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = requestBody(init);
      if (body.value === "A") {
        // Студент меняет ответ, пока PATCH(A) ещё не вернулся.
        await saveAnswerLocally("session-1", "question-1", "B", 0);
        return confirmedResponse("question-1", "A", 1);
      }
      return confirmedResponse("question-1", body.value, 2);
    });
    const first = await syncPendingAnswers("session-1", "/api/v1", fetcher as typeof fetch);
    expect(first.confirmed.map((item) => item.value)).toEqual(["A"]);
    expect(first.remaining).toBe(1);
    const [rebased] = await listPendingAnswers("session-1");
    expect(rebased).toMatchObject({ value: "B", expectedVersion: 1 });

    const second = await syncPendingAnswers("session-1", "/api/v1", fetcher as typeof fetch);
    expect(second.confirmed.map((item) => item.value)).toEqual(["B"]);
    expect(requestBody(fetcher.mock.calls[1][1] as RequestInit)).toMatchObject({ value: "B", expected_version: 1 });
    expect(await listPendingAnswers("session-1")).toHaveLength(0);
  });

  it("builds a new edit on the last confirmed version even if the caller is stale", async () => {
    await saveAnswerLocally("session-1", "question-1", "A", 0);
    await syncPendingAnswers("session-1", "/api/v1", vi.fn().mockResolvedValue(confirmedResponse("question-1", "A", 1)));
    const next = await saveAnswerLocally("session-1", "question-1", "B", 0);
    expect(next.expectedVersion).toBe(1);
  });

  it("rejects oversized values locally without sending them", async () => {
    const huge = "x".repeat(MAX_VALUE_BYTES + 10);
    const saved = await saveAnswerLocally("session-1", "question-1", huge, 0);
    expect(saved.error).toBe(ANSWER_TOO_LARGE);
    const fetcher = vi.fn();
    const outcome = await syncPendingAnswers("session-1", "/api/v1", fetcher as unknown as typeof fetch);
    expect(fetcher).not.toHaveBeenCalled();
    expect(outcome.rejected).toEqual([{ questionId: "question-1", code: ANSWER_TOO_LARGE, reason: undefined }]);
    const shorter = await saveAnswerLocally("session-1", "question-1", "short", 0);
    expect(shorter).not.toHaveProperty("error");
  });

  it("uses the value limit reported by the server for that attempt only", async () => {
    setAnswerValueLimit("session-small", 16);
    expect(answerValueLimit("session-small")).toBe(16);
    expect(answerValueLimit("session-other")).toBe(MAX_VALUE_BYTES);
    // "x" × 15 → 17 байт JSON (с кавычками): больше предела этой попытки.
    const rejected = await saveAnswerLocally("session-small", "question-1", "x".repeat(15), 0);
    expect(rejected.error).toBe(ANSWER_TOO_LARGE);
    const accepted = await saveAnswerLocally("session-small", "question-2", "x".repeat(14), 0);
    expect(accepted).not.toHaveProperty("error");
    expect(await saveAnswerLocally("session-other", "question-1", "x".repeat(15), 0)).not.toHaveProperty("error");
    // A larger server limit is honoured too; invalid values fall back to the default.
    setAnswerValueLimit("session-large", MAX_VALUE_BYTES * 2);
    expect(await saveAnswerLocally("session-large", "question-1", "x".repeat(MAX_VALUE_BYTES + 10), 0)).not.toHaveProperty("error");
    setAnswerValueLimit("session-small", 0);
    expect(answerValueLimit("session-small")).toBe(MAX_VALUE_BYTES);
    setAnswerValueLimit("session-large", 64);
    await clearSessionAnswers("session-large");
    expect(answerValueLimit("session-large")).toBe(MAX_VALUE_BYTES);
  });

  it("rotates a reused idempotency key instead of failing", async () => {
    const saved = await saveAnswerLocally("session-1", "question-1", "A", 0);
    const fetcher = vi.fn(async () => json({ detail: { code: "IDEMPOTENCY_KEY_REUSED", message: "x" } }, 409));
    const outcome = await syncPendingAnswers("session-1", "/api/v1", fetcher as typeof fetch);
    expect(outcome.rejected).toEqual([]);
    expect(outcome.remaining).toBe(1);
    const [record] = await listPendingAnswers("session-1");
    expect(record.idempotencyKey).not.toBe(saved.idempotencyKey);
    expect(record).not.toHaveProperty("error");
  });

  it("passes a timeout signal to every request", async () => {
    await saveAnswerLocally("session-1", "question-1", "A", 0);
    const fetcher = vi.fn().mockResolvedValue(confirmedResponse("question-1", "A", 1));
    await syncPendingAnswers("session-1", "/api/v1", fetcher);
    expect((fetcher.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it("clears only the submitted session", async () => {
    await saveAnswerLocally("session-1", "question-1", "A", 0);
    await saveAnswerLocally("session-2", "question-1", "B", 0);
    await clearSessionAnswers("session-1");
    expect(await listPendingAnswers("session-1")).toHaveLength(0);
    expect(await listPendingAnswers("session-2")).toHaveLength(1);
  });

  it("upgrades the legacy per-edit store", async () => {
    const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("proctoring-exam", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("pending-answers", { keyPath: "idempotencyKey" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    legacy.close();

    await saveAnswerLocally("session-1", "question-1", "v2", 0);
    expect(await listPendingAnswers("session-1")).toHaveLength(1);
    const upgraded = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open("proctoring-exam");
      request.onsuccess = () => resolve(request.result);
    });
    expect(upgraded.version).toBe(3);
    expect(Array.from(upgraded.objectStoreNames).sort()).toEqual(["answers", "versions"]);
    upgraded.close();
  });

  it("compares values structurally", () => {
    expect(stableStringify({ b: [1, { d: 1, c: 2 }], a: "x" })).toBe(stableStringify({ a: "x", b: [1, { c: 2, d: 1 }] }));
    expect(stableStringify([1, 2])).not.toBe(stableStringify([2, 1]));
  });
});

/** Сервер с правилами autosave_answer(): сначала поиск ключа, затем проверка версии. */
class AnswerServer {
  version = 0;
  value: unknown = null;
  writes = 0;
  /** Следующий запрос: «lose» — сохранён, но ответ потерян; «drop» — не дошёл. */
  next: "ok" | "lose" | "drop" = "ok";
  private revisions = new Map<string, { value: unknown; version: number }>();

  fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const mode = this.next;
    this.next = "ok";
    if (mode === "drop") throw new TypeError("offline");
    const response = this.apply(requestBody(init));
    if (mode === "lose") throw new DOMException("timeout", "TimeoutError");
    return response;
  }) as typeof fetch;

  /** Правка того же ответа с другого устройства. */
  writeElsewhere(value: unknown): void {
    this.version += 1;
    this.value = value;
  }

  private apply(body: Record<string, unknown>): Response {
    const key = String(body.idempotency_key);
    const seen = this.revisions.get(key);
    if (seen) return confirmedResponse(String(body.question_id), seen.value, seen.version);
    if (body.expected_version !== this.version) {
      return json({ detail: { code: "ANSWER_VERSION_CONFLICT", current_version: this.version } }, 409);
    }
    this.version += 1;
    this.writes += 1;
    this.value = body.value;
    this.revisions.set(key, { value: body.value, version: this.version });
    return confirmedResponse(String(body.question_id), body.value, this.version);
  }
}

describe("lost server response", () => {
  const sync = (server: AnswerServer) => syncPendingAnswers("s", "/api", server.fetch);

  it("saves the student's next edit instead of reporting a conflict with their own answer", async () => {
    const server = new AnswerServer();
    await saveAnswerLocally("s", "q", "part 1", 0);
    server.next = "lose";
    await expect(sync(server)).rejects.toBeDefined();
    expect(server.value).toBe("part 1");

    await saveAnswerLocally("s", "q", "part 1 and part 2", 0);
    const result = await sync(server);
    expect(result).toMatchObject({ conflicts: [], rejected: [], remaining: 0 });
    expect(result.confirmed.map((item) => item.value)).toEqual(["part 1", "part 1 and part 2"]);
    expect(server).toMatchObject({ value: "part 1 and part 2", version: 2 });
    expect(await listPendingAnswers("s")).toEqual([]);
  });

  it("survives several failures, edits and a sync-state between them", async () => {
    const server = new AnswerServer();
    await saveAnswerLocally("s", "q", "a", 0);
    server.next = "lose";
    await expect(sync(server)).rejects.toBeDefined();
    await saveAnswerLocally("s", "q", "ab", 0);
    server.next = "drop";
    await expect(sync(server)).rejects.toBeDefined();
    await rememberServerVersions("s", { q: server.version });
    await saveAnswerLocally("s", "q", "abc", server.version);
    server.next = "lose"; // повтор «a» прошёл, но и его ответ потерян
    await expect(sync(server)).rejects.toBeDefined();
    await saveAnswerLocally("s", "q", "abcd", server.version);
    expect(await sync(server)).toMatchObject({ conflicts: [], remaining: 0 });
    expect(server.value).toBe("abcd");
    expect(server.writes).toBe(2);
  });

  it("keeps the edit made while the lost request was in flight", async () => {
    const server = new AnswerServer();
    await saveAnswerLocally("s", "q", "old", 0);
    const editing = (async (url: RequestInfo | URL, init?: RequestInit) => {
      await saveAnswerLocally("s", "q", "new", 0);
      server.next = "lose";
      return server.fetch(url, init);
    }) as typeof fetch;
    await expect(syncPendingAnswers("s", "/api", editing)).rejects.toBeDefined();
    expect(await sync(server)).toMatchObject({ conflicts: [], remaining: 0 });
    expect(server.value).toBe("new");
  });

  it("still reports an answer changed on another device", async () => {
    const server = new AnswerServer();
    await saveAnswerLocally("s", "q", "mine", 0);
    server.next = "drop";
    await expect(sync(server)).rejects.toBeDefined();
    server.writeElsewhere("theirs");
    await saveAnswerLocally("s", "q", "mine, longer", 0);
    expect((await sync(server)).conflicts).toEqual([{ questionId: "q", currentVersion: 1 }]);
    expect(server.value).toBe("theirs");

    await resolveConflict("s", "q", false, 1);
    expect(await sync(server)).toMatchObject({ conflicts: [], remaining: 0 });
    expect(server.value).toBe("mine, longer");
  });

  it("sends the edit when the earlier value turns out to be refused", async () => {
    await saveAnswerLocally("s", "q", "bad", 0);
    await expect(syncPendingAnswers("s", "/api", (async () => json({}, 503)) as typeof fetch)).rejects.toBeDefined();
    await saveAnswerLocally("s", "q", "good", 0);
    const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) =>
      requestBody(init).value === "bad"
        ? json({ detail: { code: "ANSWER_INVALID", reason: "type" } }, 422)
        : confirmedResponse("q", "good", 1)) as typeof fetch;
    const result = await syncPendingAnswers("s", "/api", fetcher);
    expect(result.rejected).toEqual([]);
    expect(result.confirmed.map((item) => item.value)).toEqual(["good"]);
  });
});
