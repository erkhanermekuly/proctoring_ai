import { describe, expect, it } from "vitest";

import { applyPresence, prunePresence } from "./proctorPresence";

describe("proctor presence", () => {
  it("adds, refreshes and removes watchers by viewer id", () => {
    let map = applyPresence(new Map(), { viewer_id: "tab-1", viewer_name: " Дамир П. ", active: true }, 1_000);
    expect([...map.entries()]).toEqual([["tab-1", { name: "Дамир П.", seenAt: 1_000 }]]);
    map = applyPresence(map, { viewer_id: "tab-1", viewer_name: "Дамир П.", active: true }, 16_000);
    expect(map.get("tab-1")?.seenAt).toBe(16_000);
    map = applyPresence(map, { viewer_id: "tab-2", viewer_name: "Айгуль", active: true }, 17_000);
    expect(map.size).toBe(2);
    map = applyPresence(map, { viewer_id: "tab-1", active: false }, 18_000);
    expect([...map.keys()]).toEqual(["tab-2"]);
  });

  it("ignores malformed payloads and keeps the same map instance", () => {
    const map = applyPresence(new Map(), { viewer_id: "tab-1", viewer_name: "A" }, 0);
    expect(applyPresence(map, null, 1)).toBe(map);
    expect(applyPresence(map, { viewer_name: "no id" }, 1)).toBe(map);
    expect(applyPresence(map, { viewer_id: "unknown", active: false }, 1)).toBe(map);
  });

  it("drops watchers without a heartbeat for longer than the TTL", () => {
    let map = applyPresence(new Map(), { viewer_id: "tab-1", viewer_name: "A" }, 0);
    map = applyPresence(map, { viewer_id: "tab-2", viewer_name: "B" }, 30_000);
    expect(prunePresence(map, 40_000)).toBe(map);
    const pruned = prunePresence(map, 46_000);
    expect([...pruned.keys()]).toEqual(["tab-2"]);
  });
});
