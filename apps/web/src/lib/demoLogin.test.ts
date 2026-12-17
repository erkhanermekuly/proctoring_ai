import { describe, expect, it } from "vitest";

import { parseDemoAccounts } from "./demoLogin";

const ACCOUNTS = JSON.stringify([
  { role: "administrator", email: "admin@example.edu", password: "a" },
  { role: "STUDENT", email: "student@example.edu", password: "s" },
  { role: "PROCTOR", email: "proctor@example.edu", password: "p" },
]);

describe("parseDemoAccounts", () => {
  it("is off unless explicitly enabled", () => {
    expect(parseDemoAccounts(undefined, ACCOUNTS)).toEqual([]);
    expect(parseDemoAccounts("false", ACCOUNTS)).toEqual([]);
    expect(parseDemoAccounts("true", undefined)).toEqual([]);
  });

  it("keeps valid accounts in the role order student → … → administrator", () => {
    const accounts = parseDemoAccounts("true", ACCOUNTS);
    expect(accounts.map((account) => account.role)).toEqual(["STUDENT", "PROCTOR", "ADMINISTRATOR"]);
  });

  it("ignores malformed configuration", () => {
    expect(parseDemoAccounts("true", "not json")).toEqual([]);
    expect(parseDemoAccounts("true", JSON.stringify([{ role: "STUDENT" }, 5]))).toEqual([]);
  });
});
