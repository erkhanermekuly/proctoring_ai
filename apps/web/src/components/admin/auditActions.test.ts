import { describe, expect, it } from "vitest";

import { AUDIT_FAMILIES, auditDateRange } from "./auditActions";

describe("audit action families", () => {
  it("lists every action once and only under the prefix of its family", () => {
    const all = AUDIT_FAMILIES.flatMap((family) => family.actions);
    expect(new Set(all).size).toBe(all.length);
    for (const family of AUDIT_FAMILIES) {
      // Префикс раздела выбирает ровно его действия (сервер фильтрует action LIKE 'prefix%').
      expect(all.filter((code) => code.startsWith(family.prefix)).sort()).toEqual([...family.actions].sort());
    }
  });

  it("never lets a full action code match another code as a prefix", () => {
    const all = AUDIT_FAMILIES.flatMap((family) => family.actions);
    for (const code of all) {
      expect(all.filter((other) => other.startsWith(code))).toEqual([code]);
    }
  });
});

describe("audit date range", () => {
  it("covers whole local days from the first to the last one", () => {
    const range = auditDateRange("2026-09-01", "2026-09-29");
    expect(range.invalid).toBe(false);
    const from = new Date(range.createdFrom ?? "");
    const to = new Date(range.createdTo ?? "");
    expect([from.getFullYear(), from.getMonth(), from.getDate(), from.getHours(), from.getMinutes()]).toEqual([2026, 8, 1, 0, 0]);
    expect([to.getFullYear(), to.getMonth(), to.getDate(), to.getHours(), to.getMinutes(), to.getSeconds(), to.getMilliseconds()]).toEqual([
      2026, 8, 29, 23, 59, 59, 999,
    ]);
    expect(range.createdFrom?.endsWith("Z")).toBe(true);
  });

  it("allows one open end, ignores malformed input and flags a reversed period", () => {
    expect(auditDateRange("", "")).toEqual({ createdFrom: undefined, createdTo: undefined, invalid: false });
    expect(auditDateRange("2026-09-01", "").createdTo).toBeUndefined();
    expect(auditDateRange("2026-9-1", "").createdFrom).toBeUndefined();
    expect(auditDateRange("2026-09-02", "2026-09-01").invalid).toBe(true);
    expect(auditDateRange("2026-09-01", "2026-09-01").invalid).toBe(false);
  });
});
