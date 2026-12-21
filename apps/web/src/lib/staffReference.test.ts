import { beforeEach, describe, expect, it, vi } from "vitest";

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("../api", () => ({
  API_BASE: "/api/v1",
  api: vi.fn(),
  apiFetch,
  toApiError: async (response: Response) => new Error(`status ${response.status}`),
}));

import { registerStaffReference } from "./staffReference";

const snapshot = { blob: new Blob(["jpeg"], { type: "image/jpeg" }), digest: "abc" };

describe("registerStaffReference", () => {
  beforeEach(() => apiFetch.mockReset());

  it("sends one photo with the document check and the consent version", async () => {
    apiFetch.mockResolvedValue(new Response(JSON.stringify({ approved: true, registered_at: null, consent_version: "1" })));
    await expect(registerStaffReference("s1", snapshot, "1")).resolves.toMatchObject({ approved: true });
    const [url, init] = apiFetch.mock.calls[0];
    expect(url).toBe("/api/v1/sessions/s1/identity-hybrid/reference");
    expect(init.method).toBe("PUT");
    expect(init.headers).toEqual({
      "Content-Type": "image/jpeg",
      "X-Content-Sha256": "abc",
      "X-Document-Checked": "true",
      "X-Face-Consent": "1",
    });
  });

  it("reports a refusal", async () => {
    apiFetch.mockResolvedValue(new Response("{}", { status: 409 }));
    await expect(registerStaffReference("s1", snapshot, "1")).rejects.toThrow("status 409");
  });
});
