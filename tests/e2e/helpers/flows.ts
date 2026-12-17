import crypto from "node:crypto";
import fs from "node:fs";

import { ApiClient } from "./api";
import { CLIP_WEBM } from "./env";
import { apiAdvance, apiOpenSession } from "./exam";
import { record } from "./findings";
import { apiAs, ensureAssigned, ensureBaseWorld, ensureExam, ensureReady, ensureStaff, ensureUser, examOptions } from "./seed";
import { loadWorld, updateWorld } from "./state";

export function clientEvent(sequence: number, eventType: string, extra: Record<string, unknown> = {}) {
  return {
    sequence_number: sequence,
    event_type: eventType,
    source: "browser",
    started_at: new Date(Date.now() - 2_000).toISOString(),
    payload: {},
    ...extra,
  };
}

/** A WebM clip for evidence uploads: the clip recorded by Chromium in 00-setup when present. */
export function webmBytes(): Buffer {
  if (fs.existsSync(CLIP_WEBM) && fs.statSync(CLIP_WEBM).size > 1000) return fs.readFileSync(CLIP_WEBM);
  // EBML magic + filler: passes the container signature check (not playable).
  return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), crypto.randomBytes(4092)]);
}

/** Registers and uploads an evidence clip for `triggerEventIds` (POST 201 + PUT content). */
export async function apiUploadEvidence(api: ApiClient, sessionId: string, triggerEventIds: string[], bytes = webmBytes()): Promise<{ id: string; put: number }> {
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  const now = Date.now();
  const evidence = await api.must("POST", `/sessions/${sessionId}/evidence`, {
    idempotency_key: crypto.randomUUID(),
    media_type: "video/webm",
    codec: "VP8",
    sha256: sha,
    size_bytes: bytes.length,
    duration_ms: 4_000,
    started_at: new Date(now - 4_000).toISOString(),
    ended_at: new Date(now - 100).toISOString(),
    trigger_event_ids: triggerEventIds,
  });
  const put = await api.req("PUT", `/sessions/${sessionId}/evidence/${evidence.id}/content`, undefined, {
    raw: bytes,
    headers: { "Content-Type": "video/webm", "X-Content-Sha256": sha },
  });
  return { id: evidence.id, put: put.status };
}

/**
 * The completed session of the main student (05-student-exam). When the UI scenario did not
 * produce it, an equivalent session is created through the API so that proctor/teacher/appeal
 * scenarios can still be exercised.
 */
export async function ensureMainSession(): Promise<string> {
  await ensureBaseWorld();
  const world = loadWorld();
  const api = apiAs(world.users.student);
  let sessionId = world.sessions.main;
  if (!sessionId) {
    sessionId = await apiOpenSession(api, world.exams.idcheck.id);
    await apiAdvance(api, sessionId, "IN_PROGRESS");
    const detail = await api.must("GET", `/sessions/${sessionId}`);
    for (const question of detail.exam.questions) {
      const type = Object.values(world.questions).find((item) => item.id === question.id)?.type;
      const value = type === "ESSAY" ? "API fallback essay" : type === "SHORT_TEXT" ? "Astana" : null;
      if (value === null) continue;
      await api.must("PATCH", `/sessions/${sessionId}/answers`, {
        question_id: question.id,
        value,
        expected_version: 0,
        idempotency_key: crypto.randomUUID(),
      });
    }
    await api.must("POST", `/sessions/${sessionId}/events`, {
      events: [clientEvent(1, "TAB_HIDDEN"), clientEvent(2, "COPY_PASTE", { payload: { kind: "copy" } }), clientEvent(3, "MULTIPLE_FACES", { source: "client_ai", confidence: 0.9 })],
    });
    record("INFO", "FALLBACK-MAIN-SESSION", "main session created through the API (UI scenario 05 did not provide it)", { sessionId });
    updateWorld((w) => {
      w.sessions.main = sessionId!;
    });
  }
  const status = (await api.must("GET", `/sessions/${sessionId}`)).status;
  if (status === "IN_PROGRESS" || status === "TEMP_OFFLINE") await api.must("POST", `/sessions/${sessionId}/submit`);
  return sessionId;
}

/** The phone session (06) or an API-made equivalent with a PHONE_DETECTED event and a clip. */
export async function ensurePhoneSession(): Promise<string> {
  const teacher = apiAs(await ensureReady("teacher"));
  const proctor = await ensureUser("proctor");
  const student2 = await ensureUser("student2");
  const exam = await ensureExam(teacher, "simple", examOptions("simple"));
  await ensureAssigned(teacher, exam.id, [student2.id]);
  await ensureStaff(teacher, exam.id, [proctor.id], "PROCTOR");
  let sessionId = loadWorld().sessions.phone;
  const api = apiAs(student2);
  if (!sessionId) {
    sessionId = await apiOpenSession(api, exam.id);
    await apiAdvance(api, sessionId, "IN_PROGRESS");
    const ingest = await api.must("POST", `/sessions/${sessionId}/events`, {
      events: [
        clientEvent(1, "PHONE_DETECTED", {
          source: "client_ai",
          confidence: 0.8,
          quality_score: 0.9,
          model_version: "mediapipe-efficientdet-lite0-f16@4b591000",
          ended_at: new Date().toISOString(),
          payload: { label: "phone", duration_ms: 1600 },
        }),
      ],
    });
    await apiUploadEvidence(api, sessionId, [ingest.event_ids["1"]]);
    record("INFO", "FALLBACK-PHONE-SESSION", "phone session created through the API", { sessionId });
    updateWorld((w) => {
      w.sessions.phone = sessionId!;
    });
  }
  const status = (await api.must("GET", `/sessions/${sessionId}`)).status;
  if (status === "IN_PROGRESS" || status === "TEMP_OFFLINE") await api.must("POST", `/sessions/${sessionId}/submit`);
  return sessionId;
}

/** An incident by id (the API has no GET /incidents/{id}: the list is filtered by session). */
export async function findIncident(api: ApiClient, sessionId: string, incidentId: string): Promise<any> {
  const list = await api.must("GET", `/incidents?session_id=${sessionId}&limit=200`);
  const incident = list.find((item: any) => item.id === incidentId);
  if (!incident) throw new Error(`incident ${incidentId} not found in session ${sessionId}`);
  return incident;
}
