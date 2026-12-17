import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { consumeLmsAssignment, lmsReturnUrl, saveLmsIntent, takeLaunchToken } from "./lmsLaunch";

function stubBrowser(hash: string) {
  const location = { pathname: "/", search: "", hash };
  const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
    location.hash = url.includes("#") ? url.slice(url.indexOf("#")) : "";
  });
  const store = new Map<string, string>();
  vi.stubGlobal("window", { location, history: { state: null, replaceState } });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
  return { location, replaceState };
}

describe("LMS launch link", () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it("takes the one-time token from the fragment and clears the address bar", () => {
    const browser = stubBrowser("#lms_launch=abc123&lang=kk");
    expect(takeLaunchToken()).toBe("abc123");
    expect(browser.replaceState).toHaveBeenCalledWith(null, "", "/#lang=kk");
    expect(takeLaunchToken()).toBeNull();
  });

  it("ignores ordinary loads", () => {
    stubBrowser("");
    expect(takeLaunchToken()).toBeNull();
    stubBrowser("#section=exam");
    expect(takeLaunchToken()).toBeNull();
  });

  it("opens the assignment once and keeps the way back to the course", () => {
    stubBrowser("");
    saveLmsIntent({ assignmentId: "assignment-1", returnUrl: "https://lms.example.edu/app/courses/3" });
    expect(consumeLmsAssignment()).toBe("assignment-1");
    expect(consumeLmsAssignment()).toBeNull();
    expect(lmsReturnUrl()).toBe("https://lms.example.edu/app/courses/3");
  });

  it("never returns a script URL as the way back", () => {
    stubBrowser("");
    saveLmsIntent({ assignmentId: null, returnUrl: "javascript:alert(1)" });
    expect(lmsReturnUrl()).toBeNull();
  });
});
