import { beforeEach, describe, expect, it } from "vitest";

import {
  attemptPolicy,
  isLocalProfile,
  confirmAttemptPolicy,
  forgetAttemptPolicy,
  isLocalAttempt,
  isServerAssisted,
  parsePolicy,
  rememberAttemptPolicy,
  resetAttemptPolicies,
  serverMediaAllowed,
  setDeploymentProfile,
  watchAttemptPolicy,
} from "./sessionPolicy";

const LOCAL = { processing_profile: "LOCAL_ONLY", policy_version: "local-1", config_hash: "a".repeat(64) };

describe("frozen attempt policy", () => {
  beforeEach(resetAttemptPolicies);

  it("accepts only known profiles and versions", () => {
    expect(parsePolicy(LOCAL)?.profile).toBe("LOCAL_ONLY");
    expect(parsePolicy({ processing_profile: "SERVER_ASSISTED", policy_version: "server-1" })?.profile).toBe("SERVER_ASSISTED");
    // Attempts created before the policy existed carry no version.
    expect(parsePolicy({ processing_profile: "SERVER_ASSISTED" })?.policyVersion).toBeNull();
    expect(parsePolicy({ processing_profile: "LOCAL_ONLY", policy_version: "local-2" })).toBeNull();
    expect(parsePolicy({ processing_profile: "LOCAL_ONLY" })).toBeNull();
    expect(parsePolicy({ processing_profile: "FUTURE", policy_version: "local-1" })).toBeNull();
    expect(parsePolicy({})).toBeNull();
    expect(parsePolicy(null)).toBeNull();
  });

  it("remembers the policy and treats any later difference as a loss", () => {
    expect(isLocalAttempt("s1")).toBe(false);
    expect(rememberAttemptPolicy("s1", LOCAL)).not.toBeNull();
    expect(isLocalAttempt("s1")).toBe(true);
    expect(confirmAttemptPolicy("s1", LOCAL)).toBe(true);
    // The server reports another configuration for the same attempt: the policy is lost.
    expect(confirmAttemptPolicy("s1", { ...LOCAL, config_hash: "b".repeat(64) })).toBe(false);
    expect(attemptPolicy("s1")).toBeNull();
    expect(isLocalAttempt("s1")).toBe(false);
  });

  it("never falls back to another profile when the answer is unknown", () => {
    rememberAttemptPolicy("s2", LOCAL);
    expect(rememberAttemptPolicy("s2", { processing_profile: "SERVER_ASSISTED", policy_version: "server-1" })).toBeNull();
    expect(attemptPolicy("s2")).toBeNull();
    expect(confirmAttemptPolicy("unknown", LOCAL)).toBe(false);
  });

  const SERVER = { processing_profile: "SERVER_ASSISTED", policy_version: "server-1", config_hash: "d".repeat(64) };

  it("allows the server channel only on a server-assisted origin with a known policy", () => {
    // The origin profile is unknown until /processing-policy answers: nothing is allowed.
    expect(serverMediaAllowed()).toBe(false);
    rememberAttemptPolicy("s3", SERVER);
    expect(isServerAssisted("s3")).toBe(false);
    setDeploymentProfile("SERVER_ASSISTED");
    expect(isServerAssisted("s3")).toBe(true);
    expect(isServerAssisted("never-loaded")).toBe(false);
    rememberAttemptPolicy("s4", LOCAL);
    expect(isServerAssisted("s4")).toBe(false);
  });

  it("does not accept a server-assisted policy on a local-only origin or after a local one", () => {
    setDeploymentProfile("LOCAL_ONLY");
    expect(rememberAttemptPolicy("old", SERVER)).toBeNull();
    expect(rememberAttemptPolicy("s5", LOCAL)).not.toBeNull();
    setDeploymentProfile("SERVER_ASSISTED");
    forgetAttemptPolicy("s5");
    // Same tab, same attempt: a re-login or a role change cannot move it to the server channel.
    expect(rememberAttemptPolicy("s5", SERVER)).toBeNull();
    expect(rememberAttemptPolicy("s5", LOCAL)).not.toBeNull();
  });

  it("notifies watchers about a loss and a recovery only when the policy changes", () => {
    const seen: Array<string | null> = [];
    const stop = watchAttemptPolicy("s6", (policy) => seen.push(policy?.profile ?? null));
    rememberAttemptPolicy("s6", LOCAL);
    rememberAttemptPolicy("s6", LOCAL);
    confirmAttemptPolicy("s6", { ...LOCAL, policy_version: "local-2" });
    rememberAttemptPolicy("s6", LOCAL);
    stop();
    forgetAttemptPolicy("s6");
    expect(seen).toEqual(["LOCAL_ONLY", null, "LOCAL_ONLY"]);
  });

  const HYBRID = { processing_profile: "HYBRID_IDENTITY", policy_version: "hybrid-1", config_hash: "e".repeat(64) };

  it("treats HYBRID_IDENTITY as a local attempt of its own version (ADR-013)", () => {
    expect(parsePolicy(HYBRID)?.profile).toBe("HYBRID_IDENTITY");
    expect(parsePolicy({ ...HYBRID, policy_version: "local-1" })).toBeNull();
    expect(parsePolicy({ processing_profile: "HYBRID_IDENTITY" })).toBeNull();
    expect(isLocalProfile("HYBRID_IDENTITY") && isLocalProfile("LOCAL_ONLY")).toBe(true);
    expect(isLocalProfile("SERVER_ASSISTED") || isLocalProfile("FUTURE") || isLocalProfile(null)).toBe(false);
    setDeploymentProfile("SERVER_ASSISTED");
    rememberAttemptPolicy("h1", HYBRID);
    expect(isLocalAttempt("h1")).toBe(true);
    // No server channel for the attempt, even on a server-assisted origin.
    expect(isServerAssisted("h1")).toBe(false);
    // Neither a relaxed answer nor the other local profile replaces the frozen one.
    forgetAttemptPolicy("h1");
    expect(rememberAttemptPolicy("h1", SERVER)).toBeNull();
    rememberAttemptPolicy("h2", HYBRID);
    expect(confirmAttemptPolicy("h2", LOCAL)).toBe(false);
  });

  it("closes the server channel on a hybrid origin", () => {
    setDeploymentProfile("HYBRID_IDENTITY");
    expect(serverMediaAllowed()).toBe(false);
    expect(rememberAttemptPolicy("h3", SERVER)).toBeNull();
    expect(rememberAttemptPolicy("h4", HYBRID)).not.toBeNull();
  });
});
