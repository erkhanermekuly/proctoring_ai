import { expect, it } from "vitest";
import { agentStatus } from "./agentStatus";
const health = { worker: "recent", model: "ready" };
const idle = { id: "A07", counts: {}, recent: [] };
const tested = { ...idle, check: { failure: null } };
it("separates readiness, running and failed checks", () => {
  expect(agentStatus(idle, health)).toBe("idle");
  expect(agentStatus(tested, health)).toBe("available");
  expect(agentStatus({ ...tested, counts: { RUNNING: 1 } }, health)).toBe(
    "RUNNING",
  );
  expect(agentStatus({ ...tested, counts: { QUEUED: 1 } }, health)).toBe(
    "QUEUED",
  );
  expect(agentStatus({ ...tested, expired: true }, health)).toBe("expired");
  expect(
    agentStatus({ ...tested, check: { failure: "TIMEOUT" } }, health),
  ).toBe("checkFailed");
  expect(
    agentStatus({ ...tested, recent: [{ status: "FALLBACK" }] }, health),
  ).toBe("FALLBACK");
});
it("shows dependency outages only for agents that use them", () => {
  expect(agentStatus(tested)).toBe("unknown");
  const noWorker = { ...health, worker: "missing" };
  expect(agentStatus(tested, noWorker)).toBe("workerDown");
  expect(agentStatus({ ...tested, id: "A02" }, noWorker)).toBe("available");
  const noModel = { ...health, model: "unavailable" };
  expect(agentStatus({ ...tested, id: "A02" }, noModel)).toBe("modelDown");
  expect(agentStatus({ ...tested, id: "A11" }, noModel)).toBe("available");
});
