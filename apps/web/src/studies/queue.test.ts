import "fake-indexeddb/auto";
import { it, expect } from "vitest";
import { pending, queue } from "./queue";

it("restores a single pending command and keeps users separate", async () => {
  const key = "one:attempt:step";
  await queue((s) => s.put({ key, text: "draft" }));
  await queue((s) => s.put({ key, text: "answer", body: "receipt-key" }));
  expect(await pending("two:")).toEqual([]);
  expect(await pending("one:")).toEqual([{ key, text: "answer", body: "receipt-key" }]);
  await queue((s) => s.delete(key));
  expect(await pending("one:")).toEqual([]);
});

it("rejects synchronous quota failures instead of hanging", async () => {
  await expect(
    queue(() => {
      throw new DOMException("Quota", "QuotaExceededError");
    }),
  ).rejects.toMatchObject({ name: "QuotaExceededError" });
});

it("keeps the first in-flight body when another tab or an autosave writes", async () => {
  const { stage } = await import("./queue");
  const key = "tabs:a:t";
  const first = { key, text: "sent", body: "token1" };
  expect(await stage(first)).toEqual(first);
  expect(await stage({ key, text: "changed" })).toEqual(first);
  expect(await stage({ key, text: "changed", body: "token2" })).toEqual(first);
  expect(await pending("tabs:")).toEqual([first]);
});
