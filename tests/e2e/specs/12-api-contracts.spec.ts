import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { expect, test } from "../fixtures";
import { ApiClient, REFRESH_COOKIE, SESSION_MARKER_COOKIE, setCookieValue, sleep } from "../helpers/api";
import { API_URL, BASE_URL, IMAGES_DIR } from "../helpers/env";
import { apiAdvance, apiOpenSession } from "../helpers/exam";
import { record } from "../helpers/findings";
import { clientEvent, ensureMainSession, ensurePhoneSession } from "../helpers/flows";
import { apiAs, ensureAdminExam, ensureAssigned, ensureExam, ensureReady, ensureUser, updateUser, type ExamOptions } from "../helpers/seed";
import { loadWorld, updateWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { nextTotp } from "../helpers/totp";

const RANDOM_ID = "00000000-0000-4000-8000-000000000000";

/** A fresh IN_PROGRESS session of student3 on a small exam with every question type (API only). */
async function contractSession(key: string, types: string[] = ["SINGLE_CHOICE", "MATCHING", "ORDERING", "IMAGE_FILE", "ESSAY"]): Promise<{ sessionId: string; detail: any }> {
  const teacher = apiAs(await ensureReady("teacher"));
  const student3 = await ensureUser("student3");
  const options: ExamOptions = {
    title: `E2E Contract ${key} ${loadWorld().runId}`,
    questionTypes: types,
    requiresCamera: false,
    requiresMicrophone: false,
    requiresIdentity: false,
  };
  const exam = await ensureExam(teacher, `contract-${key}`, options);
  await ensureAssigned(teacher, exam.id, [student3.id]);
  const api = apiAs(loadWorld().users.student3);
  let sessionId = loadWorld().sessions[`contract-${key}`];
  if (!sessionId) {
    sessionId = await apiOpenSession(api, exam.id);
    await apiAdvance(api, sessionId, "IN_PROGRESS");
    updateWorld((w) => {
      w.sessions[`contract-${key}`] = sessionId!;
    });
  }
  return { sessionId, detail: await api.must("GET", `/sessions/${sessionId}`) };
}

test.describe("12 — API contracts (Phase B)", () => {
  test("auth: refresh token only in the HttpOnly cookie; CSRF header; rotation and reuse detection", async () => {
    const user = await ensureUser("teacher2");
    const login = await ApiClient.rawLogin(user.email, user.password);
    expect(login.status).toBe(200);
    const body = await login.json();
    expect(Object.keys(body).sort()).toEqual(expect.arrayContaining(["access_token", "access_expires_at", "expires_in", "setup_required", "token_type"]));
    expect(body.refresh_token, "no refresh token in JSON").toBeUndefined();
    expect.soft(body.expires_in).toBe(120);
    const refresh = setCookieValue(login.headers, REFRESH_COOKIE)!;
    const marker = setCookieValue(login.headers, SESSION_MARKER_COOKIE);
    expect(refresh.value.length).toBeGreaterThan(20);
    expect.soft(refresh.attributes).toMatch(/HttpOnly/i);
    expect.soft(refresh.attributes).toMatch(/Secure/i);
    expect.soft(refresh.attributes).toMatch(/SameSite=Strict/i);
    expect.soft(refresh.attributes).toMatch(/Path=\/api\/v1\/auth/i);
    expect.soft(marker?.value).toBe("1");
    expect.soft(marker?.attributes ?? "").not.toMatch(/HttpOnly/i);

    const cookie = `${REFRESH_COOKIE}=${refresh.value}`;
    await softStep("refresh with the cookie but without X-Requested-With → 403 (CSRF protection)", async () => {
      const response = await fetch(`${API_URL}/auth/refresh`, { method: "POST", headers: { Cookie: cookie } });
      expect(response.status).toBe(403);
    });
    let rotated = "";
    await softStep("refresh with cookie + X-Requested-With → 200 and a rotated cookie", async () => {
      const response = await fetch(`${API_URL}/auth/refresh`, { method: "POST", headers: { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" } });
      expect(response.status).toBe(200);
      expect((await response.json()).refresh_token).toBeUndefined();
      rotated = setCookieValue(response.headers, REFRESH_COOKIE)?.value ?? "";
      expect(rotated).not.toBe("");
      expect(rotated).not.toBe(refresh.value);
    });
    await softStep("re-using the old refresh cookie → 401, the whole family (incl. the new token) is revoked, cookies cleared", async () => {
      const reuse = await fetch(`${API_URL}/auth/refresh`, { method: "POST", headers: { Cookie: cookie, "X-Requested-With": "XMLHttpRequest" } });
      expect(reuse.status).toBe(401);
      const cleared = reuse.headers.getSetCookie().join("\n");
      expect.soft(cleared).toMatch(new RegExp(`${REFRESH_COOKIE}=;|${REFRESH_COOKIE}="";|Max-Age=0`));
      const next = await fetch(`${API_URL}/auth/refresh`, { method: "POST", headers: { Cookie: `${REFRESH_COOKIE}=${rotated}`, "X-Requested-With": "XMLHttpRequest" } });
      expect(next.status, "rotated token of the reused family is revoked too").toBe(401);
    });
    await softStep("logout revokes the access token", async () => {
      const again = await ApiClient.rawLogin(user.email, user.password);
      const tokens = await again.json();
      const out = await fetch(`${API_URL}/auth/logout`, { method: "POST", headers: { Authorization: `Bearer ${tokens.access_token}` } });
      expect(out.status).toBe(204);
      const me = await fetch(`${API_URL}/auth/me`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
      expect(me.status).toBe(401);
    });
  });

  test("MFA: 5 wrong codes burn the challenge; a code of the used step is refused", async () => {
    const user = await ensureUser("resetme");
    const api = apiAs(user);
    if (!loadWorld().users.resetme.totpSecret) {
      const setup = await api.must("POST", "/account/mfa/setup");
      const { code } = await nextTotp(setup.secret, "resetme enable");
      const enabled = await api.must("POST", "/account/mfa/enable", { code });
      updateUser("resetme", { totpSecret: setup.secret, recoveryCodes: enabled.recovery_codes });
    }
    const secret = loadWorld().users.resetme.totpSecret!;
    const challenge = await (await ApiClient.rawLogin(user.email, loadWorld().users.resetme.password)).json();
    expect(challenge.mfa_required).toBe(true);
    expect.soft(challenge.expires_in).toBe(300);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await fetch(`${API_URL}/auth/mfa/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mfa_token: challenge.mfa_token, code: "000000" }) });
      expect.soft(wrong.status).toBe(401);
      const code = ((await wrong.json()) as any).detail?.code;
      if (attempt < 4) expect.soft(code).toBe("MFA_CODE_INVALID");
    }
    const { code } = await nextTotp(secret, "burnt");
    const burnt = await fetch(`${API_URL}/auth/mfa/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mfa_token: challenge.mfa_token, code }) });
    expect(burnt.status).toBe(401);
    expect(((await burnt.json()) as any).detail?.code).toBe("MFA_TOKEN_INVALID");
    await softStep("a code of an already used 30-second step is refused (replay)", async () => {
      const first = await (await ApiClient.rawLogin(user.email, loadWorld().users.resetme.password)).json();
      const { code: used } = await nextTotp(secret, "replay");
      const ok = await fetch(`${API_URL}/auth/mfa/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mfa_token: first.mfa_token, code: used }) });
      expect(ok.status, "valid code accepted").toBe(200);
      const second = await (await ApiClient.rawLogin(user.email, loadWorld().users.resetme.password)).json();
      const replay = await fetch(`${API_URL}/auth/mfa/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mfa_token: second.mfa_token, code: used }) });
      expect(replay.status, "the same code again").toBe(401);
      expect(((await replay.json()) as any).detail?.code).toBe("MFA_CODE_INVALID");
    }, "API-MFA-REPLAY");
  });

  test("rate limits: login 10/min per account → 429 RATE_LIMITED with Retry-After", async () => {
    const email = `e2e.ratelimit.${loadWorld().runId}@example.edu`;
    const statuses: number[] = [];
    let limited: Response | null = null;
    for (let attempt = 0; attempt < 12 && !limited; attempt += 1) {
      const response = await ApiClient.rawLogin(email, "Wrong-Password-123!", undefined, false);
      statuses.push(response.status);
      if (response.status === 429) limited = response;
    }
    record("INFO", "RATE-LIMIT-LOGIN", "statuses of consecutive failed logins for one account", statuses);
    expect(limited, `429 after 10 attempts (${statuses.join(",")})`).not.toBeNull();
    expect(statuses.filter((status) => status === 401).length).toBe(10);
    expect(Number(limited!.headers.get("retry-after"))).toBeGreaterThan(0);
    const body = (await limited!.json()) as any;
    expect(body.detail?.code).toBe("RATE_LIMITED");
    expect(Number(body.detail?.retry_after)).toBeGreaterThan(0);
  });

  test("404 codes; timestamps with Z; correlation id; admin listing totals", async () => {
    const teacher = apiAs(await ensureReady("teacher"));
    const proctor = apiAs(await ensureUser("proctor"));
    const student = apiAs(await ensureReady("student"));
    for (const [client, method, pathname, body, code] of [
      [teacher, "GET", `/exams/${RANDOM_ID}`, undefined, "EXAM_NOT_FOUND"],
      [student, "GET", `/sessions/${RANDOM_ID}`, undefined, "SESSION_NOT_FOUND"],
      [teacher, "GET", `/reports/sessions/${RANDOM_ID}`, undefined, "SESSION_NOT_FOUND"],
      [teacher, "GET", `/sessions/${RANDOM_ID}/grading`, undefined, "SESSION_NOT_FOUND"],
      [proctor, "POST", `/incidents/${RANDOM_ID}/review`, { decision: "REJECTED", rationale: "E2E: no such incident here.", idempotency_key: crypto.randomUUID() }, "INCIDENT_NOT_FOUND"],
      [student, "POST", `/incidents/${RANDOM_ID}/appeal`, { rationale: "E2E: no such incident here." }, "INCIDENT_NOT_FOUND"],
    ] as const) {
      await softStep(`${method} ${pathname.replace(RANDOM_ID, "{random}")} → 404 ${code}`, async () => {
        const response = await client.req(method, pathname, body);
        expect(response.status, response.text).toBe(404);
        expect(response.json?.detail?.code).toBe(code);
      }, `API-404-${code}`);
    }
    await softStep("server-time and other timestamps use the Z suffix (regression BUG-18)", async () => {
      const examId = loadWorld().exams.idcheck?.id;
      if (!examId) return;
      const serverTime = await teacher.must("GET", `/exams/${examId}/server-time`);
      expect(serverTime.server_time).toMatch(/Z$/);
    });
    await softStep("X-Correlation-Id is echoed", async () => {
      const response = await fetch(`${API_URL}/health`, { headers: { "X-Correlation-Id": "e2e-correlation-123" } });
      expect(response.headers.get("x-correlation-id")).toBe("e2e-correlation-123");
    });
    await softStep("admin user listing reports the real total", async () => {
      const page = await ApiClient.admin().must("GET", "/admin/users?limit=2&offset=0");
      expect(page.items.length).toBeLessThanOrEqual(2);
      expect(page.total).toBeGreaterThan(5);
    });
  });

  test("answers: canonical formats are enforced (422 ANSWER_INVALID); IMAGE_FILE upload checks and replay", async () => {
    const { sessionId, detail } = await contractSession("answers");
    const api = apiAs(loadWorld().users.student3);
    const byType = (type: string) => detail.exam.questions.find((question: any) => question.question_type === type);
    const patch = (questionId: string, value: unknown) =>
      api.req("PATCH", `/sessions/${sessionId}/answers`, { question_id: questionId, value, expected_version: 0, idempotency_key: crypto.randomUUID() });
    const matching = byType("MATCHING");
    const single = byType("SINGLE_CHOICE");
    const ordering = byType("ORDERING");
    const file = byType("IMAGE_FILE");
    for (const [label, questionId, value] of [
      ["MATCHING with an unknown target index", matching.id, { [matching.options[0].id]: 99 }],
      ["MATCHING in the old {left: right-id} format", matching.id, { kz: "ast" }],
      ["SINGLE_CHOICE with an option id of another question", single.id, matching.options[0].id],
      ["SINGLE_CHOICE with a position instead of an id", single.id, 1],
      ["ORDERING that is not a permutation", ordering.id, [ordering.options[0].id]],
      ["IMAGE_FILE value that was not uploaded", file.id, { file_id: RANDOM_ID, name: "x.png", size: 1, type: "image/png", sha256: "0".repeat(64) }],
    ] as const) {
      await softStep(`422 ANSWER_INVALID: ${label}`, async () => {
        const response = await patch(questionId, value);
        expect(response.status, response.text).toBe(422);
        expect(response.json?.detail?.code).toBe("ANSWER_INVALID");
      });
    }
    await softStep("MATCHING in the canonical format is accepted", async () => {
      const value = Object.fromEntries(matching.options.map((option: any, index: number) => [option.id, matching.targets[index % matching.targets.length].index]));
      const response = await patch(matching.id, value);
      expect(response.status, response.text).toBe(200);
    });
    const png = fs.readFileSync(path.join(IMAGES_DIR, "empty.png"));
    const upload = (bytes: Buffer, type: string, name = "empty.png") =>
      api.req("PUT", `/sessions/${sessionId}/answers/${file.id}/file`, undefined, {
        raw: bytes,
        headers: { "Content-Type": type, "X-Filename": encodeURIComponent(name), "X-Content-Sha256": crypto.createHash("sha256").update(bytes).digest("hex") },
      });
    await softStep("IMAGE_FILE: unsupported type → 415; content not matching the type → 422; replay → 200 with the same file", async () => {
      const text = await upload(Buffer.from("plain text"), "text/plain", "notes.txt");
      expect(text.status).toBe(415);
      expect(text.json?.detail?.code).toBe("ANSWER_FILE_TYPE_UNSUPPORTED");
      const fake = await upload(Buffer.from("this is not a png at all"), "image/png", "fake.png");
      expect(fake.status).toBe(422);
      expect(fake.json?.detail?.code).toBe("ANSWER_FILE_SIGNATURE_MISMATCH");
      const first = await upload(png, "image/png");
      expect(first.status).toBe(201);
      const again = await upload(png, "image/png");
      expect(again.status, "same upload again").toBe(200);
      expect(again.json.file_id).toBe(first.json.file_id);
      const saved = await patch(file.id, first.json);
      expect(saved.status, saved.text).toBe(200);
    });
  });

  test("events and evidence: replay is idempotent, server events are negative, evidence signature is checked", async () => {
    const { sessionId } = await contractSession("events", ["SINGLE_CHOICE", "ESSAY"]);
    const api = apiAs(loadWorld().users.student3);
    await softStep("the same event batch twice (ms timestamps) → 200 both (regression BUG-07)", async () => {
      const batch = { events: [clientEvent(1, "TAB_HIDDEN", { started_at: new Date(Date.now() - 1234).toISOString() }), clientEvent(2, "WINDOW_BLUR")] };
      const first = await api.req("POST", `/sessions/${sessionId}/events`, batch);
      expect(first.status, first.text).toBe(200);
      const second = await api.req("POST", `/sessions/${sessionId}/events`, batch);
      expect(second.status, second.text).toBe(200);
      expect(second.json.event_ids).toEqual(first.json.event_ids);
    });
    await softStep("PROCTOR_MANUAL from the client is refused (422 EVENT_TYPE_UNKNOWN)", async () => {
      const response = await api.req("POST", `/sessions/${sessionId}/events`, { events: [clientEvent(3, "PROCTOR_MANUAL")] });
      expect(response.status).toBe(422);
      expect(JSON.stringify(response.json)).toContain("EVENT_TYPE_UNKNOWN");
    });
    let triggerId = "";
    await softStep("manual incident by a proctor: negative sequence number; sync-state counts client numbers only", async () => {
      const ingest = await api.must("POST", `/sessions/${sessionId}/events`, { events: [clientEvent(4, "COPY_PASTE", { payload: { kind: "paste" } })] });
      triggerId = ingest.event_ids["4"];
      const teacher = apiAs(loadWorld().users.teacher);
      const created = await teacher.post(`/sessions/${sessionId}/incidents`, { title: "E2E contract manual incident", severity: "low", note: "contract" });
      expect(created.status, created.text).toBe(201);
      const events = await teacher.must("GET", `/sessions/${sessionId}/events?types=PROCTOR_MANUAL`);
      expect(events[0].sequence_number).toBeLessThan(0);
      const alias = await teacher.req("PATCH", `/incidents/${created.json.id}/review`, { decision: "REJECTED", rationale: "E2E: review through the PATCH alias.", idempotency_key: crypto.randomUUID() });
      expect.soft(alias.status, `PATCH /incidents/{id}/review alias: ${alias.text.slice(0, 200)}`).toBe(200);
      const sync = await api.must("GET", `/sessions/${sessionId}/sync-state`);
      expect(sync.last_confirmed_event_sequence).toBe(4);
    });
    await softStep("evidence: random bytes → 415 EVIDENCE_FORMAT_INVALID; WebM → 204; replay of the registration → 200", async () => {
      const bytes = crypto.randomBytes(2048);
      const sha = crypto.createHash("sha256").update(bytes).digest("hex");
      const key = crypto.randomUUID();
      const now = Date.now();
      const registration = { idempotency_key: key, media_type: "video/webm", codec: "VP8", sha256: sha, size_bytes: bytes.length, duration_ms: 3000, started_at: new Date(now - 3000).toISOString(), ended_at: new Date(now - 100).toISOString(), trigger_event_ids: [triggerId] };
      const created = await api.req("POST", `/sessions/${sessionId}/evidence`, registration);
      expect(created.status, created.text).toBe(201);
      const put = await api.req("PUT", `/sessions/${sessionId}/evidence/${created.json.id}/content`, undefined, { raw: bytes, headers: { "Content-Type": "video/webm", "X-Content-Sha256": sha } });
      expect(put.status).toBe(415);
      expect(put.json?.detail?.code).toBe("EVIDENCE_FORMAT_INVALID");
      const replay = await api.req("POST", `/sessions/${sessionId}/evidence`, registration);
      expect(replay.status, "same idempotency key → 200").toBe(200);
      expect(replay.json.id).toBe(created.json.id);
      const unknown = await api.req("POST", `/sessions/${sessionId}/evidence`, { ...registration, idempotency_key: crypto.randomUUID(), trigger_event_ids: [RANDOM_ID] });
      expect(unknown.status).toBe(422);
      expect(unknown.json?.detail?.code).toBe("EVIDENCE_TRIGGER_UNKNOWN");
    });
  });

  test("rate limits per session/user: events 240/min, autosave 600/min, uploads 60/min, admin mutations 300/min", async () => {
    test.setTimeout(4 * 60_000);
    const { sessionId, detail } = await contractSession("limits", ["ESSAY", "IMAGE_FILE"]);
    const api = apiAs(loadWorld().users.student3);
    const hammer = async (count: number, send: () => Promise<{ status: number; headers: Headers; json: any }>) => {
      let limited: { status: number; headers: Headers; json: any } | null = null;
      let sent = 0;
      while (sent < count && !limited) {
        const results = await Promise.all(Array.from({ length: Math.min(20, count - sent) }, () => send()));
        sent += results.length;
        limited = results.find((result) => result.status === 429) ?? null;
      }
      return { limited, sent };
    };
    await softStep("POST /events: 429 RATE_LIMITED after 240 requests per minute per session", async () => {
      const batch = { events: [clientEvent(1, "TAB_HIDDEN")] };
      const { limited, sent } = await hammer(260, () => api.req("POST", `/sessions/${sessionId}/events`, batch, { retry429: false }));
      expect(limited, `no 429 after ${sent} requests`).not.toBeNull();
      expect(sent).toBeGreaterThan(200);
      expect(limited!.json?.detail?.code).toBe("RATE_LIMITED");
      expect(Number(limited!.headers.get("retry-after"))).toBeGreaterThan(0);
    });
    await softStep("PATCH /answers: 429 after 600 requests per minute per session", async () => {
      const essay = detail.exam.questions.find((question: any) => question.question_type === "ESSAY");
      const body = { question_id: essay.id, value: "same text", expected_version: 0, idempotency_key: crypto.randomUUID() };
      const { limited, sent } = await hammer(640, () => api.req("PATCH", `/sessions/${sessionId}/answers`, body, { retry429: false }));
      expect(limited, `no 429 after ${sent} requests`).not.toBeNull();
      expect(sent).toBeGreaterThan(560);
    });
    await softStep("uploads: 429 after 60 per minute per user", async () => {
      const file = detail.exam.questions.find((question: any) => question.question_type === "IMAGE_FILE");
      const png = fs.readFileSync(path.join(IMAGES_DIR, "empty.png"));
      const sha = crypto.createHash("sha256").update(png).digest("hex");
      const { limited, sent } = await hammer(80, () =>
        api.req("PUT", `/sessions/${sessionId}/answers/${file.id}/file`, undefined, { raw: png, headers: { "Content-Type": "image/png", "X-Filename": "empty.png", "X-Content-Sha256": sha }, retry429: false }),
      );
      expect(limited, `no 429 after ${sent} uploads`).not.toBeNull();
      expect(sent).toBeGreaterThan(55);
    });
    await softStep("administrator mutations: 429 after 300 per minute per user (duplicate group → 409 until then)", async () => {
      const admin = ApiClient.admin();
      const name = loadWorld().groups.main?.name ?? `E2E Group ${loadWorld().runId}`;
      const { limited, sent } = await hammer(340, () => admin.req("POST", "/admin/groups", { name }, { retry429: false }));
      expect(limited, `no 429 after ${sent} admin mutations`).not.toBeNull();
      expect(sent).toBeGreaterThan(280);
      expect(limited!.json?.detail?.code).toBe("RATE_LIMITED");
    });
    await sleep(100);
  });

  test("POST /media/presign: evidence and identity links by id; permissions (403) and unknown ids (404)", async () => {
    const phoneSession = await ensurePhoneSession();
    const mainSession = await ensureMainSession();
    const proctor = apiAs(await ensureUser("proctor"));
    const evidence = await proctor.must("GET", `/sessions/${phoneSession}/evidence`);
    const clip = evidence.find((item: any) => item.status === "AVAILABLE");
    expect(clip, "an available evidence clip of the phone session").toBeTruthy();
    await softStep("EVIDENCE → same-origin /api/v1/media link that serves the clip", async () => {
      const response = await proctor.post("/media/presign", { kind: "EVIDENCE", id: clip.id });
      expect(response.status, response.text).toBe(200);
      expect(response.json.url).toMatch(/^\/api\/v1\/media\//);
      expect(response.json.expires_at).toMatch(/Z$/);
      const media = await fetch(`${BASE_URL}${response.json.url}`);
      expect(media.status).toBe(200);
      expect(media.headers.get("content-type") ?? "").toMatch(/^video\/(webm|mp4)/);
      expect(media.headers.get("cache-control") ?? "").toContain("no-store");
    }, "API-PRESIGN-EVIDENCE");
    await softStep("IDENTITY → photo link for staff with identity.review", async () => {
      const checks = await proctor.must("GET", `/sessions/${mainSession}/identity-checks`);
      expect(checks.length).toBeGreaterThan(0);
      const response = await proctor.post("/media/presign", { kind: "IDENTITY", id: checks[0].id });
      expect(response.status, response.text).toBe(200);
      const media = await fetch(`${BASE_URL}${response.json.url}`);
      expect(media.status).toBe(200);
      expect(media.headers.get("content-type") ?? "").toMatch(/^image\//);
      const teacher = await apiAs(await ensureReady("teacher")).post("/media/presign", { kind: "IDENTITY", id: checks[0].id });
      expect(teacher.status, "teachers have no identity.review").toBe(403);
    }, "API-PRESIGN-IDENTITY");
    await softStep("students → 403; unknown id → 404 MEDIA_NOT_FOUND; unknown kind → 422; staff of other exams → no access", async () => {
      const student = await apiAs(await ensureReady("student")).post("/media/presign", { kind: "EVIDENCE", id: clip.id });
      expect(student.status).toBe(403);
      const unknown = await proctor.post("/media/presign", { kind: "EVIDENCE", id: RANDOM_ID });
      expect(unknown.status).toBe(404);
      expect(unknown.json?.detail?.code).toBe("MEDIA_NOT_FOUND");
      const badKind = await proctor.post("/media/presign", { kind: "ANSWER", id: clip.id });
      expect(badKind.status).toBe(422);
      const outsider = await apiAs(await ensureUser("teacher2")).post("/media/presign", { kind: "EVIDENCE", id: clip.id });
      expect([403, 404], `teacher2 is not staff of the phone exam: ${outsider.status}`).toContain(outsider.status);
    }, "API-PRESIGN-DENIED");
  });

  test("CUSTOM risk profile: the policy's signal weights are applied to a session started under it", async () => {
    const world = loadWorld();
    const policyId = world.notes.customPolicyId as string | undefined;
    test.skip(!policyId, "CUSTOM policy was not created by 02-admin-policies");
    const student3 = await ensureUser("student3");
    const exam = await ensureAdminExam("customWeights", { title: `E2E Custom weights exam ${world.runId}`, policyId, studentIds: [student3.id] });
    const api = apiAs(loadWorld().users.student3);
    const sessionId = await apiOpenSession(api, exam.id);
    await apiAdvance(api, sessionId, "IN_PROGRESS");
    await api.must("POST", `/sessions/${sessionId}/events`, { events: [clientEvent(1, "TAB_HIDDEN"), clientEvent(2, "WINDOW_BLUR")] });
    await sleep(1_500);
    const risk = await ApiClient.admin().must("GET", `/sessions/${sessionId}/risk`);
    record("INFO", "CUSTOM-RISK", "risk of a session under the CUSTOM policy (TAB_HIDDEN 0, WINDOW_BLUR 0.9)", risk);
    expect(risk.profile).toBe("CUSTOM");
    const blur = risk.factors.find((factor: any) => factor.event_type === "WINDOW_BLUR");
    expect(blur, "WINDOW_BLUR factor").toBeTruthy();
    const defaults = (world.notes.riskDefaults ?? {}) as Record<string, number>;
    expect(blur.window_contribution, "custom weight 0.9 instead of the default").toBeCloseTo(0.9 * Number(blur.strength ?? 1), 2);
    if (defaults.WINDOW_BLUR !== undefined) expect(blur.window_contribution).toBeGreaterThan(defaults.WINDOW_BLUR * Number(blur.strength ?? 1) + 0.1);
    const hidden = risk.factors.find((factor: any) => factor.event_type === "TAB_HIDDEN");
    expect(!hidden || Number(hidden.window_contribution) === 0, `TAB_HIDDEN weight 0: ${JSON.stringify(hidden)}`).toBe(true);
    await api.req("POST", `/sessions/${sessionId}/submit`);
  });
});
