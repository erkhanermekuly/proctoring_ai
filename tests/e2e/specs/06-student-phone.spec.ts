import { expect, test } from "../fixtures";
import { sleep, waitFor } from "../helpers/api";
import { launchWithCamera } from "../helpers/browsers";
import { FACE_Y4M, PHONE_Y4M } from "../helpers/env";
import { answerCurrent, navButtons, openQuestion, passConsent, passSystemCheck, startExam, startFromRules, submitFromRunner, waitSaved } from "../helpers/exam";
import { record } from "../helpers/findings";
import { IssueCollector } from "../helpers/monitor";
import { NetLog } from "../helpers/netlog";
import { apiAs, ensureAssigned, ensureExam, ensureReady, ensureStaff, ensureUser, examOptions } from "../helpers/seed";
import { loadWorld, updateWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { proctoringItem, uiLogin } from "../helpers/ui";

test.describe("06 — student with a phone in front of the camera (phone1.y4m)", () => {
  test("PHONE_DETECTED after temporal confirmation, WebM evidence clip uploaded (POST 201 + PUT 204), incident", async ({ playwright }, testInfo) => {
    test.setTimeout(8 * 60_000);
    const teacher = apiAs(await ensureReady("teacher"));
    const proctor = await ensureUser("proctor");
    const student2 = await ensureUser("student2");
    const exam = await ensureExam(teacher, "simple", examOptions("simple"));
    await ensureAssigned(teacher, exam.id, [student2.id]);
    await ensureStaff(teacher, exam.id, [proctor.id], "PROCTOR");
    const studentApi = apiAs(student2);
    const proctorApi = apiAs(proctor);

    // First sign-in takes the reference photo, and the phone clip has no face: use the face clip.
    const enrolment = await launchWithCamera(playwright.chromium, FACE_Y4M, testInfo);
    try {
      await uiLogin(await enrolment.context.newPage(), student2.email, student2.password);
    } finally {
      await enrolment.close();
    }

    const { context, close } = await launchWithCamera(playwright.chromium, PHONE_Y4M, testInfo);
    const issues = new IssueCollector();
    const page = await context.newPage();
    issues.watch(page, "phone");
    const net = new NetLog(page);
    let sessionId = "";
    try {
      await test.step("login, start the phone exam (camera + microphone, no identity check)", async () => {
        await uiLogin(page, student2.email, student2.password);
        sessionId = await startFromRules(page, exam.title);
        updateWorld((w) => {
          w.sessions.phone = sessionId;
        });
        await passConsent(page);
        const check = await passSystemCheck(page);
        expect.soft((check.response as { status: string }).status).toBe("READY");
        await startExam(page);
      });

      let startedAt = 0;
      await softStep("AI engine becomes active with object detection", async () => {
        const ai = proctoringItem(page, "AI analysis").locator(".status-text");
        await expect(ai).toHaveText("local analysis running: faces and objects", { timeout: 90_000 });
        startedAt = Date.now();
      }, "PHONE-AI");

      let phoneEvent: any = null;
      await softStep("PHONE_DETECTED is emitted once the phone is confirmed by a second frame and accepted by the API", async () => {
        phoneEvent = await waitFor(
          async () => net.sentEvents().find((event) => event.event_type === "PHONE_DETECTED" && event.status === 200),
          60_000,
          1_000,
          "PHONE_DETECTED sent (200)",
        );
        const duration = Date.parse(phoneEvent.ended_at) - Date.parse(phoneEvent.started_at);
        // Two analysed frames within a second (or three later ones): never a single frame.
        expect.soft(duration, "the phone was seen on more than one frame (ms)").toBeGreaterThan(0);
        expect.soft(phoneEvent.payload?.duration_ms).toBe(duration);
        expect.soft(phoneEvent.payload?.label).toBe("phone");
        expect.soft(phoneEvent.source).toBe("client_ai");
        expect.soft(phoneEvent.model_version).toContain("efficientdet-lite0");
        record("INFO", "PHONE-EVENTS", "events sent with the phone clip", {
          types: net.sentEvents().map((event) => event.event_type),
          aiActiveToPhoneMs: Date.parse(phoneEvent.ended_at) - startedAt,
        });
      }, "PHONE-DETECTED");

      await softStep("evidence clip is registered (POST /evidence 201) and uploaded (PUT content 204)", async () => {
        const post = await waitFor(
          async () => net.find("POST", /\/sessions\/[^/]+\/evidence$/).find((entry) => entry.status !== undefined),
          60_000,
          1_000,
          "POST /evidence",
        );
        expect(post.status, `POST /evidence → ${post.status} ${post.responseBody}`).toBe(201);
        const body = JSON.parse(post.requestBody ?? "{}");
        expect.soft(body.media_type).toMatch(/^video\/(webm|mp4)$/);
        // Phase B: the clip references the *server* id of its trigger (from the /events response).
        const batch = net.find("POST", /\/sessions\/[^/]+\/events$/).find((entry) => entry.status === 200 && (entry.requestBody ?? "").includes('"PHONE_DETECTED"'));
        const serverId = batch?.responseBody ? JSON.parse(batch.responseBody).event_ids?.[String(phoneEvent?.sequence_number)] : undefined;
        expect.soft(body.trigger_event_ids, "evidence references the server id of PHONE_DETECTED").toContain(serverId);
        const put = await waitFor(
          async () => net.find("PUT", /\/evidence\/[^/]+\/content$/).find((entry) => entry.status !== undefined),
          45_000,
          1_000,
          "PUT evidence content",
        );
        expect(put.status, `PUT content → ${put.status} ${put.responseBody}`).toBe(204);
      }, "PHONE-EVIDENCE");

      await softStep("server: evidence AVAILABLE and linked; incident titled by the most severe event (regression BUG-19)", async () => {
        const evidence = await waitFor(async () => {
          const list = await proctorApi.must("GET", `/sessions/${sessionId}/evidence`);
          return list.some((item: any) => item.status === "AVAILABLE") ? list : null;
        }, 30_000, 1_000, "evidence AVAILABLE");
        const incidents = await proctorApi.must("GET", `/sessions/${sessionId}/incidents`);
        const phoneIncident = incidents.find((incident: any) => incident.events.some((event: any) => event.event_type === "PHONE_DETECTED"));
        expect(phoneIncident, "incident containing PHONE_DETECTED").toBeTruthy();
        const phoneEventId = phoneIncident.events.find((event: any) => event.event_type === "PHONE_DETECTED").id;
        const clip = evidence.find((item: any) => item.trigger_event_ids.includes(phoneEventId));
        expect.soft(clip, "evidence references the PHONE_DETECTED server id").toBeTruthy();
        expect.soft(phoneIncident.severity).toBe("high");
        expect.soft(phoneIncident.status).toBe("NEEDS_REVIEW");
        expect.soft(phoneIncident.primary_event_type, "incident title/primary event = most severe event").toBe("PHONE_DETECTED");
        expect.soft(phoneIncident.kind).toBe("AUTO");
        const risk = await proctorApi.must("GET", `/sessions/${sessionId}/risk`);
        expect.soft(risk.factors.map((factor: any) => factor.event_type)).toContain("PHONE_DETECTED");
        const sum = risk.factors.reduce((acc: number, factor: any) => acc + Number(factor.contribution ?? 0), 0);
        record("INFO", "PHONE-SERVER", "server view of the phone session", { risk: { score: risk.score, factors: risk.factors, sum } });
        updateWorld((w) => {
          w.notes.phoneIncidentId = phoneIncident.id;
        });
      }, "PHONE-SERVER");

      await softStep("answer both questions and submit", async () => {
        const total = await navButtons(page).count();
        for (let index = 0; index < total; index += 1) {
          const type = await openQuestion(page, index);
          await answerCurrent(page, type);
          await waitSaved(page);
        }
        const response = await submitFromRunner(page);
        expect(response.status()).toBe(200);
        await expect(page.locator("section.result-card")).toBeVisible({ timeout: 20_000 });
        expect((await studentApi.must("GET", `/sessions/${sessionId}`)).status).toBe("COMPLETED");
      }, "PHONE-SUBMIT");
    } finally {
      await testInfo.attach("phone-final.png", { body: await page.screenshot().catch(() => Buffer.alloc(0)), contentType: "image/png" });
      await testInfo.attach("phone-network.json", { body: JSON.stringify({ summary: net.summary(), events: net.sentEvents() }, null, 2), contentType: "application/json" });
      await issues.finish(testInfo);
      expect.soft(issues.log.pageErrors, "uncaught page errors").toEqual([]);
      expect.soft(issues.log.csp, "CSP violations").toEqual([]);
      await close();
    }
  });

  test("evidence survives an outage of the event endpoint (regression BUG-05)", async ({ playwright }, testInfo) => {
    test.setTimeout(6 * 60_000);
    const teacher = apiAs(await ensureReady("teacher"));
    const proctor = await ensureUser("proctor");
    const student3 = await ensureUser("student3");
    const runId = loadWorld().runId;
    const exam = await ensureExam(teacher, "phoneRace" as any, { ...examOptions("simple"), title: `E2E Phone race exam ${runId}` });
    await ensureAssigned(teacher, exam.id, [student3.id]);
    await ensureStaff(teacher, exam.id, [proctor.id], "PROCTOR");
    const proctorApi = apiAs(proctor);

    const { context, close } = await launchWithCamera(playwright.chromium, PHONE_Y4M, testInfo);
    const issues = new IssueCollector();
    const page = await context.newPage();
    issues.watch(page, "phone-race");
    const net = new NetLog(page);
    // The event endpoint is unavailable (overloaded API): the outbox retries and the evidence
    // clip must still end up linked to its trigger.
    let blockUntil = 0;
    await page.route("**/api/v1/sessions/*/events", async (route) => {
      if (Date.now() < blockUntil) await route.fulfill({ status: 503, body: '{"detail":"Service Unavailable"}', contentType: "application/json" });
      else await route.continue();
    });
    let sessionId = "";
    try {
      await test.step("start the exam", async () => {
        const user = loadWorld().users.student3;
        await uiLogin(page, user.email, user.password, { totpSecret: user.totpSecret });
        sessionId = await startFromRules(page, exam.title);
        updateWorld((w) => {
          w.sessions.phoneRace = sessionId;
        });
        await passConsent(page);
        await passSystemCheck(page);
        blockUntil = Date.now() + 10 * 60_000;
        await startExam(page);
      });
      await test.step("PHONE_DETECTED is queued while /events answers 503", async () => {
        await waitFor(async () => net.sentEvents().some((event) => event.event_type === "PHONE_DETECTED"), 90_000, 1_000, "PHONE_DETECTED attempted");
      });
      await softStep("the clip waits for its trigger: no evidence POST while /events fails; stored after recovery", async () => {
        await sleep(15_000);
        const early = net.find("POST", /\/sessions\/[^/]+\/evidence$/);
        record("INFO", "EVIDENCE-RACE-EARLY", `evidence requests while /events answers 503: ${early.length}`, early.map((entry) => `${entry.status} ${entry.responseBody ?? ""}`));
        blockUntil = 0;
        await waitFor(async () => net.sentEvents().some((event) => event.event_type === "PHONE_DETECTED" && event.status === 200), 60_000, 1_000, "PHONE_DETECTED delivered after recovery");
        const post = await waitFor(
          async () => net.find("POST", /\/sessions\/[^/]+\/evidence$/).find((entry) => entry.status === 201 || entry.status === 200),
          90_000,
          1_000,
          "POST /evidence accepted after recovery",
        ).catch(() => null);
        const evidence = await waitFor(async () => {
          const list = await proctorApi.must("GET", `/sessions/${sessionId}/evidence`);
          return list.some((item: any) => item.status === "AVAILABLE") ? list : null;
        }, 90_000, 3_000, "evidence stored after the trigger arrived").catch(() => [] as any[]);
        if (evidence.length === 0) {
          record("BUG", "EVIDENCE-DROPPED-AFTER-EVENT-OUTAGE", "Evidence clip is lost when the event endpoint is unavailable when the clip is ready", {
            evidenceRequests: net.find("POST", /\/evidence$/).map((entry) => `${entry.status} ${entry.responseBody ?? ""}`),
            post: post?.status,
          });
        }
        expect(evidence.length, "evidence clip eventually stored").toBeGreaterThan(0);
      }, "EVIDENCE-AFTER-EVENT-OUTAGE");
    } finally {
      await apiAs(loadWorld().users.student3).req("POST", `/sessions/${sessionId}/submit`).catch(() => undefined);
      await testInfo.attach("phone-race-network.json", { body: JSON.stringify({ summary: net.summary(), events: net.sentEvents() }, null, 2), contentType: "application/json" });
      await issues.finish(testInfo);
      await close();
      await sleep(100);
    }
  });
});
