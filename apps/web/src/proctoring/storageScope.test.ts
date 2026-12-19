import "fake-indexeddb/auto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  attemptPolicy,
  deploymentProfile,
  isServerAssisted,
  rememberAttemptPolicy,
  resetAttemptPolicies,
  setDeploymentProfile,
  watchAttemptPolicy,
} from "./sessionPolicy";
import { LEGACY_MEDIA_DATABASES, LOCAL_SCOPE_DATABASES, isolateLocalOrigin, shareDeploymentProfile } from "./storageScope";

const SERVER = { processing_profile: "SERVER_ASSISTED", policy_version: "server-1", config_hash: "a".repeat(64) };
const LOCAL = { processing_profile: "LOCAL_ONLY", policy_version: "local-1", config_hash: "b".repeat(64) };

function createDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("jobs", { keyPath: "id" }).put({ id: "old-clip" });
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

beforeEach(() => {
  resetAttemptPolicies();
  setDeploymentProfile("SERVER_ASSISTED");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("storage scope of a local-only origin (plan P0-03)", () => {
  it("keeps local data apart from the server-mode queues", () => {
    expect(LOCAL_SCOPE_DATABASES.filter((name) => (LEGACY_MEDIA_DATABASES as readonly string[]).includes(name))).toEqual([]);
  });

  it("removes service workers of earlier versions and leaves old queues untouched", async () => {
    await createDatabase("proctoring-evidence");
    await createDatabase("proctoring-exam");
    const unregister = vi.fn(async () => true);
    vi.stubGlobal("navigator", { serviceWorker: { getRegistrations: async () => [{ unregister }, { unregister }] } });
    setDeploymentProfile("LOCAL_ONLY");
    const open = vi.spyOn(indexedDB, "open");
    const remove = vi.spyOn(indexedDB, "deleteDatabase");

    const report = await isolateLocalOrigin();

    expect(report).toEqual({ serviceWorkers: 2, legacyQueues: ["proctoring-evidence"] });
    expect(unregister).toHaveBeenCalledTimes(2);
    // The old media queue is listed by name only: never opened, imported or deleted.
    expect(open).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect((await indexedDB.databases()).map((database) => database.name)).toContain("proctoring-evidence");
  });

  it("does nothing on a server-assisted origin and survives a browser without the APIs", async () => {
    const unregister = vi.fn(async () => true);
    vi.stubGlobal("navigator", { serviceWorker: { getRegistrations: async () => [{ unregister }] } });
    expect(await isolateLocalOrigin()).toEqual({ serviceWorkers: 0, legacyQueues: [] });
    expect(unregister).not.toHaveBeenCalled();

    setDeploymentProfile("LOCAL_ONLY");
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("indexedDB", undefined);
    expect(await isolateLocalOrigin()).toEqual({ serviceWorkers: 0, legacyQueues: [] });
    vi.stubGlobal("navigator", { serviceWorker: { getRegistrations: async () => Promise.reject(new Error("blocked")) } });
    expect((await isolateLocalOrigin()).serviceWorkers).toBe(0);
  });
});

describe("tabs opened before the switch to local-only", () => {
  it("an old tab stops its server channel and offers recovery when a new tab reports LOCAL_ONLY", async () => {
    // The old tab: a server-assisted attempt is running.
    rememberAttemptPolicy("attempt-1", SERVER);
    rememberAttemptPolicy("attempt-2", LOCAL);
    const lost = vi.fn();
    watchAttemptPolicy("attempt-1", lost);
    const stop = shareDeploymentProfile();
    expect(isServerAssisted("attempt-1")).toBe(true);

    // A new tab of the same origin has just learnt the profile from the server.
    const other = new BroadcastChannel("proctoring-processing-profile");
    other.postMessage({ type: "profile", profile: "LOCAL_ONLY" });
    await tick();

    expect(deploymentProfile()).toBe("LOCAL_ONLY");
    expect(isServerAssisted("attempt-1")).toBe(false);
    expect(attemptPolicy("attempt-1")).toBeNull();
    expect(lost).toHaveBeenCalledWith(null);
    // A local-only attempt of that tab is not affected.
    expect(attemptPolicy("attempt-2")?.profile).toBe("LOCAL_ONLY");
    // The forgotten attempt cannot come back as server-assisted in this tab.
    expect(rememberAttemptPolicy("attempt-1", SERVER)).toBeNull();
    other.close();
    stop();
  });

  it("never relaxes a local-only tab and ignores foreign messages", async () => {
    setDeploymentProfile("LOCAL_ONLY");
    const stop = shareDeploymentProfile();
    const other = new BroadcastChannel("proctoring-processing-profile");
    other.postMessage({ type: "profile", profile: "SERVER_ASSISTED" });
    other.postMessage({ type: "something-else" });
    other.postMessage(null);
    await tick();
    expect(deploymentProfile()).toBe("LOCAL_ONLY");
    other.close();
    stop();
  });

  it("announces its own profile to the other tabs", async () => {
    setDeploymentProfile("LOCAL_ONLY");
    const other = new BroadcastChannel("proctoring-processing-profile");
    const received = vi.fn();
    other.onmessage = (event) => received(event.data);
    const stop = shareDeploymentProfile();
    await tick();
    expect(received).toHaveBeenCalledWith({ type: "profile", profile: "LOCAL_ONLY" });
    other.close();
    stop();
  });
});
