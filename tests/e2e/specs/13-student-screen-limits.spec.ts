import crypto from "node:crypto";

import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { ApiClient, sleep, waitFor } from "../helpers/api";
import { newAppContext } from "../helpers/browsers";
import { card, openQuestionOfType, passConsent, passSystemCheck, startExam, startFromRules, submitFromRunner, syncBadge } from "../helpers/exam";
import { record } from "../helpers/findings";
import { NetLog } from "../helpers/netlog";
import { apiAs, ensureAssigned, ensureExam, ensureReady, ensureStaff, ensureUser } from "../helpers/seed";
import { loadWorld, updateWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { EN, goTo, proctoringItem, uiLogin } from "../helpers/ui";

/** Keeps every getDisplayMedia stream reachable so the test can simulate "Stop sharing". */
const CAPTURE_SCREEN_STREAMS = `
(() => {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return;
  const original = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
  window.__screenStreams = [];
  navigator.mediaDevices.getDisplayMedia = async (constraints) => {
    const stream = await original(constraints);
    window.__screenStreams.push(stream);
    return stream;
  };
})();
`;

/** Monitoring → list → the student's attempt: Session review opens with the live view. */
async function openLiveReview(page: Page, examTitle: string, studentName: string): Promise<void> {
  await goTo(page, EN.nav.monitoring);
  const select = page.getByLabel("Exam", { exact: true }).first();
  await expect(select.locator("option", { hasText: examTitle }).first()).toBeAttached();
  const label = (await select.locator("option").allInnerTexts()).find((text) => text.startsWith(examTitle));
  await select.selectOption({ label });
  await page.getByRole("group", { name: "Monitoring view" }).getByRole("button", { name: "List", exact: true }).click();
  await page.getByRole("button", { name: `Open ${studentName}`, exact: true }).click();
  await expect(page.locator(".review-header h1")).toHaveText(studentName);
}

/** The video really plays: it has a picture and its clock moves. */
async function expectPlaying(page: Page, selector: string): Promise<{ width: number; height: number }> {
  const video = page.locator(selector);
  await expect(video).toBeVisible({ timeout: 40_000 });
  const read = () => video.evaluate((element) => {
    const { videoWidth, videoHeight, currentTime } = element as HTMLVideoElement;
    return { width: videoWidth, height: videoHeight, time: currentTime };
  });
  await expect.poll(async () => (await read()).width, { timeout: 30_000 }).toBeGreaterThan(0);
  const { time } = await read();
  await expect.poll(async () => (await read()).time, { timeout: 15_000 }).toBeGreaterThan(time);
  const { width, height } = await read();
  return { width, height };
}

test.describe("13 — screen sharing and answer limits", () => {
  test("screen-share exam: the proctor and the teacher see the monitor live, one SCREEN_SHARE_STOP signal with evidence, resume sharing", async ({ page, context, browser }) => {
    test.setTimeout(8 * 60_000);
    await context.addInitScript(CAPTURE_SCREEN_STREAMS);
    const teacherUser = await ensureReady("teacher");
    const teacher = apiAs(teacherUser);
    const proctor = await ensureUser("proctor");
    const student2 = await ensureUser("student2");
    // The exam uses the policy version from 02 (retention 21 days, full screen not required) so
    // that the evidence expiry proves the session policy is applied (regression BUG-17).
    const policyId = (loadWorld().notes.policyV2Id as string | undefined) ?? null;
    const exam = await ensureExam(teacher, "screenShare", {
      title: `E2E Screen-share exam ${loadWorld().runId}`,
      questionTypes: ["SHORT_TEXT"],
      requiresCamera: true,
      requiresMicrophone: true,
      requiresScreenShare: true,
      requiresIdentity: false,
      durationMinutes: 30,
      policyId,
    });
    await ensureAssigned(teacher, exam.id, [student2.id]);
    await ensureStaff(teacher, exam.id, [proctor.id], "PROCTOR");
    const net = new NetLog(page);
    let sessionId = "";

    await test.step("start: system check requests the screen, start acquires it", async () => {
      await uiLogin(page, student2.email, student2.password);
      sessionId = await startFromRules(page, exam.title);
      updateWorld((w) => {
        w.sessions.screen = sessionId;
      });
      await passConsent(page);
      const check = await passSystemCheck(page);
      expect.soft((check.request as any).screen_share).toBe(true);
      expect.soft((check.request as any).details?.display_surface).toBe("monitor");
      await startExam(page);
      await expect(proctoringItem(page, "Screen").locator(".status-text")).toHaveText("active");
      await expect(proctoringItem(page, "AI analysis").locator(".status-text")).toHaveText(/local analysis running/, { timeout: 90_000 });
    });

    // Two staff members watch the same attempt: each has a connection of their own.
    const staff = [
      { role: "proctor", user: proctor, context: await newAppContext(browser) },
      { role: "teacher", user: teacherUser, context: await newAppContext(browser) },
    ];
    const watching: Page[] = [];
    await softStep("the proctor and the teacher see the student's monitor and camera; the student is told", async () => {
      for (const { role, user, context: staffContext } of staff) {
        const staffPage = await staffContext.newPage();
        watching.push(staffPage);
        await uiLogin(staffPage, user.email, user.password);
        await openLiveReview(staffPage, exam.title, student2.full_name);
        const monitor = await expectPlaying(staffPage, "video.wall-screen");
        await expectPlaying(staffPage, "video.wall-camera");
        record("INFO", "LIVE-MONITOR", `${role} watches the monitor ${monitor.width}×${monitor.height}`);
        // The monitor is shown whole: the camera never covers its corner, where messages pop up.
        const boxes = await Promise.all(["video.wall-screen", "video.wall-camera"].map((selector) => staffPage.locator(selector).boundingBox()));
        const [screenBox, cameraBox] = boxes.map((box) => box!);
        expect.soft(screenBox.y + screenBox.height <= cameraBox.y || screenBox.x + screenBox.width <= cameraBox.x, "the camera does not overlap the monitor").toBe(true);
        await expect.soft(staffPage.getByRole("button", { name: "Student's monitor in full screen" })).toBeVisible();
      }
      await expect(page.getByText("A proctor is watching your camera and screen")).toBeVisible();
    }, "LIVE-MONITOR");

    let stoppedAt = 0;
    await softStep("student stops sharing: status, one screen signal with the right timestamp (regression BUG-09)", async () => {
      stoppedAt = Date.now();
      await page.evaluate(() => {
        const streams = (window as unknown as { __screenStreams: MediaStream[] }).__screenStreams;
        const track = streams[streams.length - 1].getVideoTracks()[0];
        track.stop();
        track.dispatchEvent(new Event("ended"));
      });
      await expect(proctoringItem(page, "Screen").locator(".status-text")).toHaveText("not active");
      await expect(page.getByRole("button", { name: "Resume screen sharing" })).toBeVisible();
      const events = await waitFor(
        async () => {
          const sent = net.sentEvents(stoppedAt).filter((event) => event.status === 200);
          return sent.some((event) => event.event_type === "SCREEN_SHARE_STOP") ? sent : null;
        },
        30_000,
        1_000,
        "SCREEN_SHARE_STOP sent",
      );
      const stop = events.find((event) => event.event_type === "SCREEN_SHARE_STOP")!;
      expect.soft(Math.abs(Date.parse(stop.started_at) - stoppedAt)).toBeLessThan(1_500);
      await sleep(3_000);
      const risk = await apiAs(proctor).must("GET", `/sessions/${sessionId}/risk`);
      const screenFactors = risk.factors.filter((factor: any) => ["SCREEN_SHARE_STOP", "SCREEN_TRACK_ENDED"].includes(factor.event_type));
      record("INFO", "SCREEN-STOP-EVENTS", "events and risk factors for one 'stop sharing' action", {
        events: events.map((event) => event.event_type),
        factors: risk.factors,
      });
      expect.soft(screenFactors.length, "one risk signal for one 'stop sharing' action").toBeLessThanOrEqual(1);
    }, "SCREEN-STOP");

    await softStep("evidence clip for SCREEN_SHARE_STOP is uploaded; retention follows the session policy snapshot", async () => {
      const put = await waitFor(
        async () => net.find("PUT", /\/evidence\/[^/]+\/content$/, stoppedAt).find((entry) => entry.status !== undefined),
        60_000,
        1_000,
        "PUT evidence content",
      );
      expect(put.status).toBe(204);
      const evidence = await waitFor(async () => {
        const list = await apiAs(proctor).must("GET", `/sessions/${sessionId}/evidence`);
        return list.length ? list : null;
      }, 20_000, 1_000, "evidence listed");
      const clip = evidence[evidence.length - 1];
      const retentionDays = Math.round((Date.parse(clip.expires_at) - Date.parse(clip.uploaded_at ?? clip.created_at ?? clip.started_at)) / 86_400_000);
      const policies = await ApiClient.admin().must("GET", "/policies");
      const examPolicy = policyId ? policies.find((policy: any) => policy.id === policyId) : policies.find((policy: any) => policy.is_active);
      const expected = examPolicy?.settings_json?.retention_days ?? 14;
      record("INFO", "EVIDENCE-RETENTION", `evidence expires after ${retentionDays} days; expected ${expected} (${examPolicy ? `policy ${examPolicy.name} v${examPolicy.version}` : "default settings"})`);
      expect.soft(retentionDays, "evidence retention follows the session policy (regression BUG-17)").toBe(expected);
    }, "SCREEN-EVIDENCE");

    await softStep("the staff see that the monitor is not shared; the camera stays live", async () => {
      for (const staffPage of watching) {
        await expect(staffPage.getByText(/The student is not sharing the screen, although the exam requires it/)).toBeVisible();
        await expect(staffPage.locator("video.wall-screen")).toHaveCount(0);
        await expectPlaying(staffPage, "video.wall-camera");
      }
    }, "LIVE-MONITOR-STOPPED");

    await softStep("'Resume screen sharing' restores the screen stream — for the staff too", async () => {
      await page.getByRole("button", { name: "Resume screen sharing" }).click();
      await expect(proctoringItem(page, "Screen").locator(".status-text")).toHaveText("active");
      for (const staffPage of watching) await expectPlaying(staffPage, "video.wall-screen");
      for (const { context: staffContext } of staff) await staffContext.close();
    }, "SCREEN-RESUME");

    await softStep("submit", async () => {
      await openQuestionOfType(page, "SHORT_TEXT");
      await card(page).getByRole("textbox").fill("screen-share exam answer");
      await expect(syncBadge(page)).toHaveText(/Saved on the server/, { timeout: 20_000 });
      const response = await submitFromRunner(page);
      expect(response.status()).toBe(200);
      await expect(page.locator("section.result-card")).toBeVisible({ timeout: 20_000 });
    });
  });

  test("an answer over the 64 KB limit is reported to the student (regression BUG-04)", async ({ page }) => {
    test.setTimeout(3 * 60_000);
    const teacher = apiAs(await ensureReady("teacher"));
    const student2 = await ensureUser("student2");
    const exam = await ensureExam(teacher, "edgeLarge", {
      title: `E2E Long essay exam ${loadWorld().runId}`,
      questionTypes: ["ESSAY"],
      requiresCamera: false,
      requiresMicrophone: false,
      requiresIdentity: false,
      durationMinutes: 30,
    });
    await ensureAssigned(teacher, exam.id, [student2.id]);
    const net = new NetLog(page);
    await uiLogin(page, student2.email, student2.password);
    const sessionId = await startFromRules(page, exam.title);
    await passConsent(page);
    await passSystemCheck(page);
    await startExam(page);
    // ~36 000 Cyrillic characters ≈ 70 KB of UTF-8 JSON — a long but realistic essay.
    const essay = "Академическая честность — основа доверия к результатам экзамена. ".repeat(560);
    await openQuestionOfType(page, "ESSAY");
    await card(page).getByRole("textbox").fill(essay);
    await sleep(6_000);
    const patches = net.find("PATCH", /\/answers$/);
    const badge = (await syncBadge(page).innerText()).trim();
    record("INFO", "LARGE-ANSWER", "oversized essay", { chars: essay.length, statuses: patches.map((entry) => entry.status), badge });
    // Rejected either by the API (422) or already by the client before sending: the student must be told.
    await expect.soft(syncBadge(page), "the badge tells the student the answer was not accepted").toHaveText(/Not accepted by the server/);
    await expect.soft(card(page).locator(".answer-error, [role=alert]").first(), "reason shown in the question").toBeVisible();
    record("INFO", "LARGE-ANSWER-CHECK", patches.length ? `oversized answer sent, API → ${patches.map((entry) => entry.status).join(",")}` : "oversized answer rejected by the client without a request");
    const detail = await apiAs(student2).must("GET", `/sessions/${sessionId}`);
    const essayId = detail.exam.questions[0].id;
    const direct = await apiAs(student2).req("PATCH", `/sessions/${sessionId}/answers`, { question_id: essayId, value: essay, expected_version: 0, idempotency_key: crypto.randomUUID() });
    expect(direct.status, "the API itself refuses the oversized answer").toBe(422);
    await apiAs(student2).req("POST", `/sessions/${sessionId}/submit`);
  });
});
