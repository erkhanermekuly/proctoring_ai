import "fake-indexeddb/auto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "../api";
vi.mock("../api", () => ({ api: vi.fn() }));

import { deleteTemplate, deviceFingerprint, resetDevice, saveTemplate, templateStatus } from "../proctoring/identity/templateStore";
import { confirmDeviceCode, confirmInPerson, confirmLocalIdentity, deviceState, loadDeviceState, registerDevice, type DeviceEnrollmentRow } from "./deviceEnrollment";

const NOW = Date.parse("2026-12-19T10:00:00Z");
const DAY = 86_400_000;

function row(extra: Partial<DeviceEnrollmentRow> = {}): DeviceEnrollmentRow {
  return {
    id: "e1",
    status: "CONFIRMED",
    key_fingerprint: "f".repeat(64),
    model_version: "identity-1",
    created_at: "2026-12-01T10:00:00Z",
    confirmed_at: "2026-12-01T10:05:00Z",
    expires_at: "2027-05-30T10:05:00Z",
    ...extra,
  };
}

const template = (extra = {}) => ({ owner: "s1", enrollmentId: "e1", modelVersion: "identity-1", createdAt: NOW - DAY, expiresAt: NOW + DAY, ...extra });

function calls(): Array<{ path: string; method: string; body: unknown }> {
  return vi.mocked(api).mock.calls.map(([path, init]) => ({
    path,
    method: init?.method ?? "GET",
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  }));
}

beforeEach(async () => {
  vi.mocked(api).mockReset();
  await resetDevice();
});

describe("state of this device (plan P0-04)", () => {
  const fingerprint = "f".repeat(64);

  it("is ready only with a staff-confirmed enrollment and the template bound to it", () => {
    expect(deviceState([row()], fingerprint, template(), NOW).kind).toBe("READY");
  });

  it("is not enrolled when the enrollment belongs to another device", () => {
    expect(deviceState([row({ key_fingerprint: "a".repeat(64) })], fingerprint, template(), NOW).kind).toBe("NONE");
    expect(deviceState([], fingerprint, template(), NOW).kind).toBe("NONE");
  });

  it("waits for the staff member while the enrollment is pending", () => {
    const pending = row({ status: "PENDING", confirmed_at: null, expires_at: null });
    expect(deviceState([pending], fingerprint, template(), NOW).kind).toBe("PENDING");
  });

  it("asks to enroll again when the template is missing, expired or bound to another enrollment", () => {
    expect(deviceState([row()], fingerprint, null, NOW).kind).toBe("STALE");
    expect(deviceState([row()], fingerprint, template({ expiresAt: NOW - 1 }), NOW).kind).toBe("STALE");
    expect(deviceState([row()], fingerprint, template({ enrollmentId: "old" }), NOW).kind).toBe("STALE");
  });

  it("ignores an expired or revoked enrollment", () => {
    expect(deviceState([row({ expires_at: "2026-12-10T00:00:00Z" })], fingerprint, template(), NOW).kind).toBe("NONE");
    expect(deviceState([row({ status: "REVOKED" })], fingerprint, template(), NOW).kind).toBe("NONE");
  });
});

describe("device enrollment requests carry no biometrics", () => {
  it("sends only the public key and the model version, then binds the template", async () => {
    await saveTemplate("s1", new Float32Array(128).fill(0.1), 30 * DAY);
    vi.mocked(api).mockResolvedValueOnce({ ...row({ status: "PENDING", confirmed_at: null, expires_at: null }), code: "123456", code_expires_at: "2026-12-19T10:15:00Z" });
    const created = await registerDevice("s1");
    expect(created.code).toBe("123456");
    const [request] = calls();
    expect(request.path).toBe("/account/device-enrollments");
    expect(Object.keys(request.body as object).sort()).toEqual(["model_version", "public_key"]);
    expect((request.body as { public_key: string }).public_key).toMatch(/^[A-Za-z0-9_-]{100,200}$/);
    expect((await templateStatus("s1"))?.enrollmentId).toBe("e1");
  });

  it("loads the state of this device and caps the template lifetime by the server's", async () => {
    await saveTemplate("s1", new Float32Array(128).fill(0.1), 400 * DAY);
    const fingerprint = await deviceFingerprint();
    const expires = new Date(Date.now() + 10 * DAY).toISOString();
    vi.mocked(api).mockResolvedValueOnce({ ...row({ status: "PENDING", confirmed_at: null, expires_at: null, key_fingerprint: fingerprint }), code: "1", code_expires_at: expires });
    await registerDevice("s1");
    vi.mocked(api).mockResolvedValueOnce({ items: [row({ key_fingerprint: fingerprint, expires_at: expires })], ttl_days: 180, local_only: true });
    const loaded = await loadDeviceState("s1");
    expect(loaded.state.kind).toBe("READY");
    expect(loaded.ttlDays).toBe(180);
    expect((await templateStatus("s1"))!.expiresAt).toBeLessThanOrEqual(Date.parse(expires));
    await deleteTemplate("s1");
    vi.mocked(api).mockResolvedValueOnce({ items: [row({ key_fingerprint: fingerprint, expires_at: expires })], ttl_days: 180, local_only: true });
    expect((await loadDeviceState("s1")).state.kind).toBe("STALE");
  });

  it("confirms identity with a signed challenge only: no image, features or similarity", async () => {
    vi.mocked(api)
      .mockResolvedValueOnce({ challenge: "header.payload.signature", expires_in: 120, enrollments: [] })
      .mockResolvedValueOnce({ status: "READY", server_time: "2026-12-19T10:00:00Z", server_deadline: null, identity_decision: "MATCH" });
    const lifecycle = await confirmLocalIdentity("session-1", "e1");
    expect(lifecycle.status).toBe("READY");
    const [challenge, confirm] = calls();
    expect(challenge).toMatchObject({ path: "/sessions/session-1/identity-local/challenge", method: "POST", body: undefined });
    expect(confirm.path).toBe("/sessions/session-1/identity-local");
    expect(Object.keys(confirm.body as object).sort()).toEqual(["challenge", "enrollment_id", "signature"]);
    // ECDSA P-256 r‖s in base64url: 64 bytes → 86 characters.
    expect((confirm.body as { signature: string }).signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
  });

  it("staff confirm a device by the student's code and an identity by the document", async () => {
    vi.mocked(api).mockResolvedValue({});
    await confirmDeviceCode("student-1", "654321");
    await confirmInPerson("session-1");
    expect(calls()).toEqual([
      { path: "/admin/users/student-1/device-enrollments/confirm", method: "POST", body: { code: "654321" } },
      { path: "/sessions/session-1/identity-local/in-person", method: "POST", body: { document_checked: true } },
    ]);
  });
});
