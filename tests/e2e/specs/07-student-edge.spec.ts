import type { Browser, Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { ApiClient, iso, sleep, waitFor } from "../helpers/api";
import { newAppContext } from "../helpers/browsers";
import { answerCurrent, card, openQuestionOfType, passConsent, passSystemCheck, startExam, startFromRules, submitFromRunner, syncBadge, timerMs, waitSaved } from "../helpers/exam";
import { record } from "../helpers/findings";
import { NetLog } from "../helpers/netlog";
import { apiAs, ensureAdminExam, ensureAssigned, ensureExam, ensureReady, ensureUser, type ExamOptions } from "../helpers/seed";
import { loadWorld, updateWorld, type ExamRecord } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { EN, goTo, proctoringItem, uiLogin } from "../helpers/ui";

/** Exams without camera/microphone so the edge cases isolate the exam core. */
async function edgeExam(key: string, title: string, durationMinutes = 45): Promise<ExamRecord> {
  const teacher = apiAs(await ensureReady("teacher"));
  const student2 = await ensureUser("student2");
  const options: ExamOptions = {
    title: `${title} ${loadWorld().runId}`,
    questionTypes: ["SHORT_TEXT", "ESSAY"],
    requiresCamera: false,
    requiresMicrophone: false,
    requiresIdentity: false,
    durationMinutes,
  };
  const exam = await ensureExam(teacher, key, options);
  await ensureAssigned(teacher, exam.id, [student2.id]);
  return exam;
}

async function loginStudent2(page: Page): Promise<void> {
  const student2 = await ensureUser("student2");
  await uiLogin(page, student2.email, student2.password);
}

async function startEdgeExam(page: Page, examTitle: string, login = true): Promise<string> {
  if (login) await loginStudent2(page);
  const sessionId = await startFromRules(page, examTitle);
  await passConsent(page);
  await passSystemCheck(page);
  await startExam(page);
  return sessionId;
}

async function serverSession(sessionId: string): Promise<any> {
  return apiAs(await ensureUser("student2")).must("GET", `/sessions/${sessionId}`);
}

async function serverValue(sessionId: string, questionId: string): Promise<unknown> {
  return (await serverSession(sessionId)).answers.find((answer: any) => answer.question_id === questionId)?.value;
}

async function withStudentPage<T>(browser: Browser, body: (page: Page) => Promise<T>): Promise<T> {
  const context = await newAppContext(browser);
  try {
    return await body(await context.newPage());
  } finally {
    await context.close();
  }
}

test.describe("07 — exam core edge cases (autosave, clocks, long offline, policies, deadlines, boot)", () => {
  test("worker auto-submit at the deadline: attempt started, browser closed (checked at the end of this file)", async ({ page }) => {
    const exam = await edgeExam("workerDeadline", "E2E Worker deadline exam", 1);
    const sessionId = await startEdgeExam(page, exam.title);
    await openQuestionOfType(page, "SHORT_TEXT");
    await answerCurrent(page, "SHORT_TEXT", "answer before the browser was closed");
    await waitSaved(page);
    const detail = await serverSession(sessionId);
    updateWorld((w) => {
      w.sessions.workerDeadline = sessionId;
      w.notes.workerDeadlineAt = detail.server_deadline;
    });
    await page.close();
  });

  test("boot: 5xx / network error / 429 on the session restore shows the retry screen, not the login form", async ({ page }) => {
    await loginStudent2(page);
    for (const [label, handler] of [
      ["503", (route: any) => route.fulfill({ status: 503, body: '{"detail":"Service Unavailable"}', contentType: "application/json" })],
      ["network error", (route: any) => route.abort("internetdisconnected")],
      ["429", (route: any) => route.fulfill({ status: 429, headers: { "Retry-After": "5" }, body: '{"detail":{"code":"RATE_LIMITED","retry_after":5}}', contentType: "application/json" })],
    ] as const) {
      await softStep(`restore fails with ${label} → "Server unavailable" + Retry; Retry restores the session`, async () => {
        await page.route("**/api/v1/auth/refresh", handler);
        await page.reload();
        const boot = page.locator(".boot[role=alert]");
        await expect(boot).toBeVisible({ timeout: 20_000 });
        await expect(boot.getByRole("heading", { name: "Server unavailable" })).toBeVisible();
        await expect(page.locator('input[name="password"]'), "no login form").toHaveCount(0);
        await page.unroute("**/api/v1/auth/refresh");
        await boot.getByRole("button", { name: "Retry" }).click();
        await expect(page.locator(".app-shell")).toBeVisible({ timeout: 20_000 });
      }, `BOOT-RETRY-${label.replace(/\s+/g, "-").toUpperCase()}`);
    }
  });

  test("autosave: an edit made while the previous save is in flight reaches the server (regression BUG-02)", async ({ page }) => {
    test.setTimeout(4 * 60_000);
    const exam = await edgeExam("edgeRace", "E2E Autosave race exam");
    const questionId = loadWorld().questions.SHORT_TEXT.id;
    const sessionId = await startEdgeExam(page, exam.title);
    updateWorld((w) => {
      w.sessions.edgeRace = sessionId;
    });
    await expect.soft(proctoringItem(page, "AI analysis").locator(".status-text"), "exam without a camera: AI is not used").toHaveText("Not used in this exam");
    let delayed = false;
    await page.route("**/api/v1/sessions/*/answers", async (route) => {
      if (!delayed) {
        delayed = true;
        await sleep(3_000);
      }
      await route.continue();
    });
    await openQuestionOfType(page, "SHORT_TEXT");
    const input = card(page).getByRole("textbox");
    const firstRequest = page.waitForRequest((request) => request.url().includes("/answers") && request.method() === "PATCH");
    await input.fill("first part");
    await firstRequest;
    await input.fill("first part + second part typed while saving");
    await sleep(8_000);
    const saved = await serverValue(sessionId, questionId);
    if (saved !== "first part + second part typed while saving") {
      record("BUG", "AUTOSAVE-INFLIGHT-EDIT-LOST", "An edit typed while the previous PATCH is in flight never reaches the server", { server: saved, badge: await syncBadge(page).innerText() });
    }
    expect.soft(saved, "latest edit on the server").toBe("first part + second part typed while saving");
    await expect.soft(syncBadge(page)).toHaveText(/Saved on the server/);
    const response = await submitFromRunner(page);
    expect(response.status()).toBe(200);
    expect(await serverValue(sessionId, questionId)).toBe("first part + second part typed while saving");
  });

  test("client clock 3 minutes ahead: timer, events and token refresh still work (regression BUG-06)", async ({ page }) => {
    test.setTimeout(4 * 60_000);
    const exam = await edgeExam("edgeClock", "E2E Clock skew exam");
    const net = new NetLog(page);
    await page.clock.install({ time: Date.now() + 3 * 60_000 });
    await page.clock.resume();
    const sessionId = await startEdgeExam(page, exam.title);
    updateWorld((w) => {
      w.sessions.edgeClock = sessionId;
    });
    await softStep("timer uses the server deadline despite the skewed local clock", async () => {
      const detail = await serverSession(sessionId);
      const expected = Date.parse(detail.server_deadline) - Date.now();
      expect(Math.abs((await timerMs(page)) - expected)).toBeLessThan(10_000);
    });
    const since = Date.now();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await sleep(1_000);
    await openQuestionOfType(page, "ESSAY");
    await card(page).getByRole("textbox").fill("clock skew essay");
    await waitSaved(page);
    await sleep(25_000);
    const batches = net.find("POST", /\/events$/, since);
    const statuses = batches.map((entry) => entry.status);
    const accepted = batches.filter((entry) => entry.status === 200);
    if (accepted.length === 0) {
      record("BUG", "EVENTS-CLIENT-CLOCK", "With a client clock 3 min ahead no event batch is accepted", { statuses, body: batches[0]?.responseBody });
    }
    expect.soft(accepted.length, `POST /events statuses with +3 min clock: ${statuses.join(",")}`).toBeGreaterThan(0);
    const blur = net.sentEvents(since).find((event) => event.event_type === "WINDOW_BLUR" && event.status === 200);
    if (blur) expect.soft(Math.abs(Date.parse(blur.started_at) - Date.now()), "event re-stamped to server time").toBeLessThan(60_000);
    const refreshes = net.find("POST", /^\/auth\/refresh$/, since).length;
    record("INFO", "REFRESH-CLOCK-SKEW", `token refreshes in ~27 s with a +3 min clock and 2-min tokens: ${refreshes}`);
    expect.soft(refreshes, "no refresh storm").toBeLessThanOrEqual(2);
    await apiAs(await ensureUser("student2")).req("POST", `/sessions/${sessionId}/submit`);
  });

  test("long network loss (> 45 s) with the default policy: TEMP_OFFLINE, back to IN_PROGRESS, answers kept", async ({ page, context }) => {
    test.setTimeout(6 * 60_000);
    const exam = await edgeExam("edgeOffline", "E2E Long offline exam");
    const net = new NetLog(page);
    const sessionId = await startEdgeExam(page, exam.title);
    updateWorld((w) => {
      w.sessions.edgeOffline = sessionId;
    });
    const text = "written before the network loss + during a 2-minute outage";
    await openQuestionOfType(page, "ESSAY");
    await answerCurrent(page, "ESSAY", "written before the network loss");
    await waitSaved(page);
    const offlineAt = Date.now();
    await context.setOffline(true);
    await answerCurrent(page, "ESSAY", text);
    await softStep("worker marks the session TEMP_OFFLINE (no heartbeat for 45 s)", async () => {
      await waitFor(async () => (await serverSession(sessionId)).status === "TEMP_OFFLINE", 150_000, 5_000, "TEMP_OFFLINE");
      record("INFO", "TEMP-OFFLINE", `TEMP_OFFLINE after ${Math.round((Date.now() - offlineAt) / 1000)} s offline`);
    }, "WORKER-TEMP-OFFLINE");
    await context.setOffline(false);
    await softStep("after reconnect: IN_PROGRESS again, outage answer saved, NETWORK_LOST delivered", async () => {
      await waitFor(async () => (await serverSession(sessionId)).status === "IN_PROGRESS", 40_000, 2_000, "IN_PROGRESS");
      await waitFor(async () => (await serverValue(sessionId, loadWorld().questions.ESSAY.id)) === text, 30_000, 1_000, "outage answer");
      await expect(syncBadge(page)).toHaveText(/Saved on the server/, { timeout: 20_000 });
      await expect.soft(proctoringItem(page, "Network").locator(".status-text")).toHaveText(/Online|online/);
      const lost = await waitFor(
        async () => net.sentEvents(offlineAt).find((event) => event.event_type === "NETWORK_LOST" && event.status === 200),
        30_000,
        1_000,
        "NETWORK_LOST accepted after reconnect",
      ).catch(() => null);
      expect.soft(lost?.status, "NETWORK_LOST accepted").toBe(200);
      const incidents = await apiAs(await ensureUser("student2")).get(`/sessions/${sessionId}`);
      void incidents;
    }, "RECONNECT-AFTER-TEMP-OFFLINE");
    await apiAs(await ensureUser("student2")).req("POST", `/sessions/${sessionId}/submit`);
  });

  test("policy “end the session after 1 minute offline”: the worker terminates the attempt; the student sees it", async ({ page, context }) => {
    test.setTimeout(8 * 60_000);
    const world = loadWorld();
    const policyId = world.notes.offlinePolicyId as string | undefined;
    test.skip(!policyId, "offline-terminate policy was not created by 02-admin-policies");
    const student2 = await ensureUser("student2");
    const exam = await ensureAdminExam("offlineTerminate", {
      title: `E2E Offline-terminate exam ${world.runId}`,
      policyId,
      studentIds: [student2.id],
      durationMinutes: 30,
      extraTimeMinutes: 10,
    });
    await loginStudent2(page);
    const sessionId = await startFromRules(page, exam.title);
    updateWorld((w) => {
      w.sessions.offlineTerminate = sessionId;
    });
    await passConsent(page);
    await passSystemCheck(page);
    await softStep("ready step: rules with the extra time and the connection-loss rule of the policy", async () => {
      const summary = page.locator("section.rules-summary");
      await expect(summary).toContainText("30 min + 10 min extra time (40 min in total)");
      await expect(summary.getByTestId("rules-offline")).toContainText("If there is no connection to the server for more than 1 min, the attempt ends automatically");
      await expect(page.locator("main")).toContainText("40 min in total");
    }, "READY-RULES-EXTRA-OFFLINE");
    await startExam(page);
    const detail = await serverSession(sessionId);
    expect.soft(detail.proctoring?.require_fullscreen, "exam policy (not the default) applies: full screen not required").toBe(false);
    const offlineAt = Date.now();
    await context.setOffline(true);
    await softStep("worker ends the attempt (TERMINATED) after the offline limit", async () => {
      await waitFor(async () => {
        const status = (await serverSession(sessionId)).status;
        return status === "TERMINATED" ? status : null;
      }, 300_000, 10_000, "TERMINATED by the offline policy");
      const final = await serverSession(sessionId);
      record("INFO", "OFFLINE-TERMINATE", `terminated ${Math.round((Date.now() - offlineAt) / 1000)} s after going offline`, {
        termination_reason: final.termination_reason,
        status: final.status,
      });
    }, "POLICY-OFFLINE-TERMINATE");
    await context.setOffline(false);
    await softStep("student UI closes the attempt after reconnecting", async () => {
      await expect(page.getByText(/The attempt was ended early/)).toBeVisible({ timeout: 60_000 });
    }, "POLICY-OFFLINE-TERMINATE-UI");
  });

  test("policy PAUSE: offline time does not count — no auto-submit while offline, deadline extended on return (audit session.resumed)", async ({ page, context }) => {
    test.setTimeout(9 * 60_000);
    const world = loadWorld();
    const policyId = world.notes.pausePolicyId as string | undefined;
    test.skip(!policyId, "PAUSE policy was not created by 02-admin-policies");
    const student2 = await ensureUser("student2");
    const exam = await ensureAdminExam("offlinePause", { title: `E2E Offline-pause exam ${world.runId}`, policyId, studentIds: [student2.id], durationMinutes: 1 });
    await loginStudent2(page);
    const sessionId = await startFromRules(page, exam.title);
    updateWorld((w) => {
      w.sessions.offlinePause = sessionId;
    });
    await passConsent(page);
    await passSystemCheck(page);
    await expect.soft(page.locator("section.rules-summary").getByTestId("rules-offline")).toContainText("While there is no connection, the attempt's time does not run");
    await startExam(page);
    const started = await serverSession(sessionId);
    const deadline0 = Date.parse(started.server_deadline);
    await openQuestionOfType(page, "SHORT_TEXT");
    await answerCurrent(page, "SHORT_TEXT", "answered before the connection was lost");
    await waitSaved(page);
    const offlineAt = Date.now();
    await context.setOffline(true);

    await softStep("offline past the deadline + grace: the worker does not submit the paused attempt", async () => {
      await waitFor(async () => (await serverSession(sessionId)).status === "TEMP_OFFLINE", 150_000, 5_000, "TEMP_OFFLINE");
      // Deadline + SUBMISSION_GRACE_SECONDS (60) + a full worker cycle (60) + margin.
      const until = deadline0 + 60_000 + 70_000;
      if (until > Date.now()) await sleep(until - Date.now());
      const paused = await serverSession(sessionId);
      record("INFO", "PAUSE-OFFLINE", `status ${Math.round((Date.now() - deadline0) / 1000)} s after the original deadline: ${paused.status}`);
      expect(paused.status, "paused attempt is not auto-submitted").toBe("TEMP_OFFLINE");
    }, "POLICY-PAUSE-NO-AUTOSUBMIT");

    const backAt = Date.now();
    await context.setOffline(false);
    await softStep("back online: IN_PROGRESS, deadline extended by the offline time, audit session.resumed", async () => {
      const resumed = await waitFor(async () => {
        const detail = await serverSession(sessionId);
        return detail.status === "IN_PROGRESS" ? detail : null;
      }, 60_000, 2_000, "IN_PROGRESS after reconnect");
      const extendedBy = Date.parse(resumed.server_deadline) - deadline0;
      const offlineMs = backAt - offlineAt;
      record("INFO", "PAUSE-EXTENSION", `deadline extended by ${Math.round(extendedBy / 1000)} s after ${Math.round(offlineMs / 1000)} s offline`);
      expect(extendedBy, "extension ≈ offline time (from the last signal before the loss)").toBeGreaterThan(offlineMs - 20_000);
      expect(extendedBy).toBeLessThan(offlineMs + 30_000);
      expect(Date.parse(resumed.server_deadline)).toBeGreaterThan(Date.now());
      const audit = await ApiClient.admin().must("GET", `/admin/audit-logs?action=session.resumed&object_id=${sessionId}&limit=5`);
      expect(audit.length, "audit session.resumed").toBeGreaterThan(0);
      expect(Number(audit[0].new_values?.deadline_extended_seconds)).toBeGreaterThan(60);
      await expect(page.locator(".exam-runner")).toBeVisible();
      await expect.poll(() => timerMs(page), { message: "timer shows the extended time", timeout: 20_000 }).toBeGreaterThan(20_000);
    }, "POLICY-PAUSE-RESUME");

    await softStep("the student finishes normally after the extension", async () => {
      const response = await submitFromRunner(page);
      expect(response.status()).toBe(200);
      const final = await serverSession(sessionId);
      expect(final.status).toBe("COMPLETED");
      expect(final.answers.find((answer: any) => answer.question_id === loadWorld().questions.SHORT_TEXT.id)?.value).toBe("answered before the connection was lost");
    }, "POLICY-PAUSE-SUBMIT");
  });

  test("detector “Browser and screen” off: tab / focus / full-screen events are not recorded", async ({ page }) => {
    test.setTimeout(4 * 60_000);
    const world = loadWorld();
    const policyId = world.notes.noBrowserPolicyId as string | undefined;
    test.skip(!policyId, "no-browser-detector policy was not created by 02-admin-policies");
    const student3 = await ensureUser("student3");
    const exam = await ensureAdminExam("noBrowser", { title: `E2E No browser detector exam ${world.runId}`, policyId, studentIds: [student3.id] });
    const net = new NetLog(page);
    const user = loadWorld().users.student3;
    await uiLogin(page, user.email, user.password, { totpSecret: user.totpSecret });
    const sessionId = await startFromRules(page, exam.title);
    await passConsent(page);
    await passSystemCheck(page);
    await startExam(page);
    const detail = await apiAs(user).must("GET", `/sessions/${sessionId}`);
    expect.soft(detail.proctoring?.detectors?.browser).toBe(false);
    await softStep("blur, tab hidden and full-screen change produce no events", async () => {
      const since = Date.now();
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await sleep(300);
      await page.evaluate(() => {
        delete (document as unknown as Record<string, unknown>).hidden;
        document.dispatchEvent(new Event("visibilitychange"));
        document.dispatchEvent(new Event("fullscreenchange"));
      });
      await sleep(12_000);
      const sent = net.sentEvents(since).map((event) => event.event_type);
      record("INFO", "NO-BROWSER-EVENTS", "events sent after blur / hidden / fullscreenchange with the browser detector off", sent);
      expect(sent.filter((type) => ["TAB_HIDDEN", "WINDOW_BLUR", "FULLSCREEN_EXIT", "SCREEN_SHARE_STOP", "SCREEN_TRACK_ENDED"].includes(type))).toEqual([]);
      const heartbeats = net.find("POST", /\/heartbeat$/, since).filter((entry) => entry.status === 200);
      expect(heartbeats.length, "the session is alive").toBeGreaterThan(0);
    }, "POLICY-NO-BROWSER-EVENTS");
    await apiAs(user).req("POST", `/sessions/${sessionId}/submit`);
  });

  test("deadline in an open browser: the client submits by itself at 00:00", async ({ page }) => {
    test.setTimeout(4 * 60_000);
    const exam = await edgeExam("edgeDeadline", "E2E One-minute exam", 1);
    const sessionId = await startEdgeExam(page, exam.title);
    updateWorld((w) => {
      w.sessions.edgeDeadline = sessionId;
    });
    await openQuestionOfType(page, "SHORT_TEXT");
    await answerCurrent(page, "SHORT_TEXT", "answered just before the deadline");
    await waitSaved(page);
    const result = page.locator("section.result-card");
    await expect(result, "result view after automatic submission").toBeVisible({ timeout: 100_000 });
    const detail = await serverSession(sessionId);
    expect(detail.status).toBe("COMPLETED");
    const lateBy = Date.parse(detail.submitted_at) - Date.parse(detail.server_deadline);
    expect.soft(lateBy, "submitted within the grace period").toBeLessThan(60_000);
    expect.soft(detail.answers.find((answer: any) => answer.question_id === loadWorld().questions.SHORT_TEXT.id)?.value).toBe("answered just before the deadline");
  });

  test("worker auto-submit at the deadline: the closed attempt is COMPLETED with its answers (audit session.auto_submitted)", async ({ browser }) => {
    test.setTimeout(6 * 60_000);
    const world = loadWorld();
    const sessionId = world.sessions.workerDeadline;
    test.skip(!sessionId, "the attempt was not started");
    const deadline = Date.parse(String(world.notes.workerDeadlineAt));
    // Deadline + SUBMISSION_GRACE_SECONDS (60 s) + one worker cycle (60 s) + margin.
    const timeout = Math.max(30_000, deadline + 60_000 + 60_000 + 45_000 - Date.now());
    const final = await waitFor(async () => {
      const detail = await serverSession(sessionId);
      return ["COMPLETED", "TERMINATED"].includes(detail.status) ? detail : null;
    }, timeout, 5_000, "worker submitted the abandoned attempt");
    expect(final.status).toBe("COMPLETED");
    expect.soft(final.answers.find((answer: any) => answer.question_id === world.questions.SHORT_TEXT.id)?.value).toBe("answer before the browser was closed");
    const audit = await ApiClient.admin().must("GET", `/admin/audit-logs?action=session.auto_submitted&object_id=${sessionId}&limit=5`);
    expect.soft(audit.length, "audit entry session.auto_submitted").toBeGreaterThan(0);
    record("INFO", "WORKER-AUTO-SUBMIT", "abandoned attempt closed by the worker", {
      deadline: world.notes.workerDeadlineAt,
      submitted_at: final.submitted_at,
      lateSeconds: Math.round((Date.parse(final.submitted_at) - deadline) / 1000),
    });
    await softStep("the student sees the attempt in My results", async () => {
      await withStudentPage(browser, async (page) => {
        await loginStudent2(page);
        await goTo(page, EN.nav.results);
        const title = world.exams.workerDeadline.title;
        const cardLocator = page.locator("article.result-item").filter({ has: page.getByRole("heading", { name: title }) });
        await expect(cardLocator).toBeVisible();
        await expect(cardLocator).toContainText("Completed");
      });
    }, "WORKER-AUTO-SUBMIT-RESULTS");
  });
});
