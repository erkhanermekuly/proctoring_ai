import crypto from "node:crypto";

import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { namelessControls, unlabeledFormControls } from "../helpers/a11y";
import { sleep, waitFor } from "../helpers/api";
import {
  answerCurrent,
  apiAdvance,
  assignmentButton,
  assignmentRow,
  card,
  expectedValue,
  fileValueMatches,
  navButtons,
  openAssignment,
  openQuestion,
  openQuestionOfType,
  passConsent,
  passIdentity,
  passSystemCheck,
  rulesHeading,
  startExam,
  submitFromRunner,
  syncBadge,
  timerMs,
  waitSaved,
} from "../helpers/exam";
import { record } from "../helpers/findings";
import { NetLog } from "../helpers/netlog";
import { ALL_TYPES as TYPES, AUTO_POINTS, TOTAL_POINTS, apiAs, ensureBaseWorld } from "../helpers/seed";
import { loadWorld, updateWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { EN, goTo, proctoringItem, uiLogin } from "../helpers/ui";

const ESSAY_BASE = "Academic integrity means doing my own work honestly. (E2E)";

function stableJson(value: unknown): string {
  const normalise = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalise);
    if (item && typeof item === "object") {
      return Object.keys(item as object)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = normalise((item as Record<string, unknown>)[key]);
          return acc;
        }, {});
    }
    return item;
  };
  return JSON.stringify(normalise(value));
}

async function serverAnswers(sessionId: string): Promise<Record<string, { value: unknown; version: number }>> {
  const student = loadWorld().users.student;
  const detail = await apiAs(student).must("GET", `/sessions/${sessionId}`);
  return Object.fromEntries(detail.answers.map((answer: any) => [answer.question_id, { value: answer.value, version: answer.version }]));
}

async function inputValue(page: Page, type: string): Promise<string> {
  await openQuestionOfType(page, type);
  return card(page).getByRole(type === "NUMERIC" ? "spinbutton" : "textbox").first().inputValue();
}

test.describe("05 — student: main exam (camera + microphone + identity check, all 10 question types)", () => {
  test("rules → consent → system check → identity (liveness) → exam → offline → token refresh → reload → single tab → submit → My results", async ({
    page,
    context,
    issues,
  }) => {
    test.setTimeout(25 * 60_000);
    await ensureBaseWorld();
    const world = loadWorld();
    const student = world.users.student;
    const exam = world.exams.idcheck;
    const studentApi = apiAs(student);
    const net = new NetLog(page);
    const questionIdByType = Object.fromEntries(Object.entries(world.questions).map(([type, question]) => [question.id, type]));
    const typeOfQuestion = (questionId: string) => questionIdByType[questionId];
    let sessionId = "";
    let detail: any = null;

    await test.step("login and see the assignment", async () => {
      await uiLogin(page, student.email, student.password);
      await goTo(page, EN.nav.exam);
      const row = assignmentRow(page, exam.title);
      await expect(row).toHaveCount(1);
      await expect.soft(row).toContainText("Camera, Microphone, Identity check");
      await expect.soft(row).toContainText("0 of 1");
      await expect.soft(assignmentButton(page, exam.title)).toHaveAccessibleName(`Start: ${exam.title}`);
    });

    await softStep("Start opens the rules screen (no attempt yet); Continue to preparation creates the session", async () => {
      await assignmentButton(page, exam.title).click();
      await expect(rulesHeading(page)).toBeVisible();
      const main = page.locator("main");
      await expect.soft(main).toContainText("Allowed materials");
      await expect.soft(main).toContainText("A calculator is not allowed.");
      await expect.soft(main).toContainText("Your score is shown after all answers have been reviewed.");
      await expect.soft(main).toContainText("Open the exam in one browser tab only.");
      const before = await studentApi.must("GET", "/me/assignments");
      expect(before.find((item: any) => item.exam.id === exam.id)?.active_session ?? null, "rules screen creates no attempt").toBeNull();
      const [created] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/v1/sessions") && r.request().method() === "POST"),
        page.getByRole("button", { name: "Continue to preparation" }).click(),
      ]);
      expect(created.status()).toBe(201);
      sessionId = (await created.json()).id;
      updateWorld((w) => {
        w.sessions.main = sessionId;
      });
      await passConsent(page);
    }, "STUDENT-RULES-CONSENT");
    if (!sessionId) sessionId = await openAssignment(page, exam.title, studentApi);

    await softStep("system check: camera, microphone, browser, network, performance", async () => {
      const systemCheck = await passSystemCheck(page);
      const request = systemCheck.request as Record<string, unknown>;
      expect.soft(request.camera).toBe(true);
      expect.soft(request.microphone).toBe(true);
      expect.soft(request.browser_supported).toBe(true);
      expect.soft(request.network_ok).toBe(true);
      expect.soft((systemCheck.response as { status: string }).status).toBe("IDENTITY_CHECK");
    }, "STUDENT-SYSTEM-CHECK");

    await softStep("identity check: liveness challenge times out with a still camera → skip → photo sent with details", async () => {
      const outcome = await passIdentity(page);
      record("INFO", "IDENTITY-LIVENESS", "identity capture details sent with the photo", { attempts: outcome.livenessAttempts, details: outcome.details });
      expect.soft(outcome.details?.liveness?.challenge).toBe("turn-head-left-right");
      expect.soft(outcome.details?.liveness?.passed).toBe(false);
      expect.soft(["TIMEOUT", "QUALITY_NOT_REACHED", "DETECTOR_UNAVAILABLE"]).toContain(outcome.details?.liveness?.reason);
      const status = await studentApi.must("GET", `/me/sessions/${sessionId}/identity-status`);
      // The photo is the one of the reference: the server confirms the identity without a person.
      expect.soft(outcome.decision).toBe("MATCH");
      expect.soft(status.status).toBe("VERIFIED");
    }, "STUDENT-IDENTITY");

    let fullscreenActive = false;
    await softStep("ready step: full-screen notice; Start exam enters full screen", async () => {
      await expect.soft(page.getByText("When you press “Start exam”, the page switches to full screen.")).toBeVisible();
      await expect(proctoringItem(page, "Camera")).toBeVisible();
      await startExam(page);
      fullscreenActive = await page.evaluate(() => Boolean(document.fullscreenElement));
      record("INFO", "FULLSCREEN", `document.fullscreenElement after start: ${fullscreenActive}`);
      expect.soft(fullscreenActive, "the runner is in full screen (require_fullscreen=true by default)").toBe(true);
    }, "STUDENT-START");

    await test.step("fallback: make sure the session is IN_PROGRESS and the runner is visible", async () => {
      const status = (await studentApi.must("GET", `/sessions/${sessionId}`)).status;
      if (status !== "IN_PROGRESS") {
        record("BUG", "STUDENT-FLOW-FALLBACK", `UI flow left the session in ${status}; continued through the API`);
        await apiAdvance(studentApi, sessionId, "IN_PROGRESS");
        await page.reload();
        await openAssignment(page, exam.title, studentApi);
      }
      await expect(page.locator(".exam-runner")).toBeVisible({ timeout: 30_000 });
      detail = await studentApi.must("GET", `/sessions/${sessionId}`);
      expect(detail.status).toBe("IN_PROGRESS");
      expect(detail.exam.questions).toHaveLength(10);
      expect(detail.server_deadline).toMatch(/Z$/);
      expect.soft(detail.proctoring?.require_fullscreen, "default policy").toBe(true);
      expect.soft(detail.proctoring?.allow_copy_paste).toBe(false);
    });

    await softStep("timer is driven by the server deadline", async () => {
      const remaining = await timerMs(page);
      const serverRemaining = Date.parse(detail.server_deadline) - Date.parse(detail.server_time);
      expect(Math.abs(remaining - serverRemaining), `timer ${remaining} vs server ${serverRemaining}`).toBeLessThan(15_000);
    });

    await softStep("proctoring status bar: camera, microphone, screen, network, AI (MediaPipe), full screen", async () => {
      await expect.soft(proctoringItem(page, "Camera").locator(".status-text")).toHaveText("active", { timeout: 30_000 });
      await expect.soft(proctoringItem(page, "Microphone").locator(".status-text")).toHaveText("active");
      await expect.soft(proctoringItem(page, "Screen").locator(".status-text")).toHaveText("not required");
      await expect.soft(proctoringItem(page, "Network").locator(".status-text")).toHaveText("Online · connected to the proctor", { timeout: 30_000 });
      const ai = proctoringItem(page, "AI analysis").locator(".status-text");
      await expect(ai).toHaveText(/local analysis running|reduced analysis/, { timeout: 90_000 });
      record("INFO", "AI-STATUS", `AI status: "${await ai.innerText()}"`);
      expect.soft(await ai.innerText(), "MediaPipe faces + objects").toBe("local analysis running: faces and objects");
      if (fullscreenActive) await expect.soft(proctoringItem(page, "Full screen").locator(".status-text")).toHaveText("On");
    }, "STUDENT-STATUS-BAR");

    await softStep("question image attachment is shown to the student (same-origin media URL)", async () => {
      await openQuestionOfType(page, "SINGLE_CHOICE");
      const image = card(page).locator(".question-attachments img").first();
      if ((await image.count()) === 0) {
        record("INFO", "STUDENT-ATTACHMENT-ABSENT", "the SINGLE_CHOICE question has no attachment (API-created bank)");
        return;
      }
      expect(await image.getAttribute("src")).toMatch(/^\/api\/v1\/media\//);
      await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth), { message: "attachment rendered" }).toBeGreaterThan(0);
    }, "STUDENT-ATTACHMENT");

    const answeredTypes: string[] = [];
    await softStep("answer every question type through the UI (autosave → Saved on the server)", async () => {
      const total = await navButtons(page).count();
      expect(total).toBe(10);
      for (let index = 0; index < total; index += 1) {
        const type = await openQuestion(page, index);
        await test.step(`Q${index + 1}: ${type}`, async () => {
          await answerCurrent(page, type);
          await waitSaved(page);
          answeredTypes.push(type);
        });
      }
      expect(answeredTypes.sort()).toEqual([...TYPES].sort());
      await expect(page.locator(".question-progress")).toHaveText("Answered 10 of 10");
      const patchStatuses = net.find("PATCH", /\/answers$/).map((entry) => entry.status);
      expect.soft(patchStatuses.every((status) => status === 200), `PATCH /answers statuses ${patchStatuses}`).toBe(true);
    }, "STUDENT-ANSWERS");

    await softStep("server has every answer in the canonical format (option ids, {left id: target index}, uploaded file)", async () => {
      const answers = await serverAnswers(sessionId);
      for (const question of detail.exam.questions) {
        const type = typeOfQuestion(question.id);
        const value = answers[question.id]?.value;
        if (type === "IMAGE_FILE") {
          expect.soft(fileValueMatches(value), `IMAGE_FILE value ${JSON.stringify(value)}`).toBe(true);
          continue;
        }
        const expected = expectedValue(type, question);
        const normalise = (item: unknown) => (type === "MULTIPLE_CHOICE" && Array.isArray(item) ? [...item].sort() : item);
        expect.soft(stableJson(normalise(value)), `${type} saved value`).toBe(stableJson(normalise(expected)));
      }
    }, "STUDENT-ANSWERS-SERVER");

    await softStep("“Clear the answer” (single choice): null saved, progress drops, the answer can be given again", async () => {
      const questionId = world.questions.SINGLE_CHOICE.id;
      await openQuestionOfType(page, "SINGLE_CHOICE");
      const clear = card(page).getByTestId("answer-clear");
      await expect(clear).toHaveText("Clear the answer");
      await clear.click();
      await expect(card(page).getByRole("radio", { checked: true })).toHaveCount(0);
      await waitSaved(page);
      await expect(page.locator(".question-progress")).toHaveText("Answered 9 of 10");
      await expect(clear, "the button disappears with the answer").toHaveCount(0);
      expect((await serverAnswers(sessionId))[questionId]?.value ?? null, "cleared answer is null on the server").toBeNull();
      await answerCurrent(page, "SINGLE_CHOICE");
      await waitSaved(page);
      await expect(page.locator(".question-progress")).toHaveText("Answered 10 of 10");
      await openQuestionOfType(page, "MULTIPLE_CHOICE");
      await expect(card(page).getByTestId("answer-clear"), "no clear button for multiple choice").toHaveCount(0);
    }, "STUDENT-CLEAR-ANSWER");

    await softStep("shuffled options: UI shows options and matching targets in the server's order", async () => {
      for (const type of ["SINGLE_CHOICE", "MULTIPLE_CHOICE", "MATCHING"]) {
        const question = detail.exam.questions.find((q: any) => typeOfQuestion(q.id) === type);
        await openQuestionOfType(page, type);
        if (type === "MATCHING") {
          const shown = (await card(page).locator("select").first().locator("option").allInnerTexts()).slice(1).map((text) => text.trim());
          expect.soft(shown, "matching targets in server order").toEqual(question.targets.map((target: any) => target.text));
          continue;
        }
        const shown = (await card(page).locator("label.choice span").allInnerTexts()).map((text) => text.trim());
        expect.soft(shown, `${type}: displayed order = server order`).toEqual(question.options.map((option: any) => option.text));
      }
    }, "UI-RANDOMIZE-OPTIONS");

    await softStep("every input of every question has an accessible name", async () => {
      const total = await navButtons(page).count();
      const problems: string[] = [];
      for (let index = 0; index < total; index += 1) {
        const type = await openQuestion(page, index);
        for (const item of await namelessControls(page, card(page))) problems.push(`${type}: ${item}`);
        for (const item of await unlabeledFormControls(page, "article.question-card")) problems.push(`${type}: ${item}`);
      }
      for (const item of await namelessControls(page, page.locator(".exam-runner"))) problems.push(`runner: ${item}`);
      expect.soft(problems, "controls without accessible name").toEqual([]);
    });

    await softStep("browser events (copy, blur, tab hidden, full-screen exit) are sent with correct timestamps; Return to full screen", async () => {
      const since = Date.now();
      const triggers: Record<string, number> = {};
      await openQuestionOfType(page, "ESSAY");
      const textarea = card(page).getByRole("textbox");
      await textarea.focus();
      await page.keyboard.press("Control+A");
      triggers.COPY_PASTE = Date.now();
      await page.keyboard.press("Control+C");
      await sleep(700);
      triggers.WINDOW_BLUR = Date.now();
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      await sleep(1_200);
      triggers.TAB_HIDDEN = Date.now();
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await sleep(300);
      await page.evaluate(() => {
        delete (document as unknown as Record<string, unknown>).hidden;
      });
      await sleep(700);
      triggers.FULLSCREEN_EXIT = Date.now();
      if (await page.evaluate(() => Boolean(document.fullscreenElement))) await page.evaluate(() => document.exitFullscreen());
      else await page.evaluate(() => document.dispatchEvent(new Event("fullscreenchange")));
      const sent = await waitFor(
        async () => {
          const events = net.sentEvents(since).filter((event) => event.status === 200);
          const types = new Set(events.map((event) => event.event_type));
          return Object.keys(triggers).every((type) => types.has(type)) ? events : null;
        },
        30_000,
        1_000,
        "POST /events 200 with COPY_PASTE, WINDOW_BLUR, TAB_HIDDEN, FULLSCREEN_EXIT",
      );
      for (const [type, at] of Object.entries(triggers)) {
        const event = sent.find((item) => item.event_type === type)!;
        const delta = Date.parse(event.started_at) - at;
        expect.soft(Math.abs(delta), `${type} started_at within 1.5 s of the trigger (delta ${delta} ms)`).toBeLessThan(1_500);
        expect.soft(event.source).toBe("browser");
      }
      const sequences = net.sentEvents().map((event) => event.sequence_number);
      expect.soft(new Set(sequences).size, "sequence numbers are unique").toBe(sequences.length);
      expect.soft(sequences.every((value) => value > 0), "client sequence numbers are positive").toBe(true);
      const back = page.getByTestId("proctoring-return-fullscreen");
      await expect.soft(back, "“Return to full screen” offered after leaving full screen").toBeVisible();
      if (await back.isVisible().catch(() => false)) {
        await back.click();
        await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement)), { message: "back in full screen" }).toBe(true);
      }
    }, "STUDENT-EVENTS");

    const offlineEssay = `${ESSAY_BASE} [edited offline]`;
    const offlineShort = "Astana (offline)";
    let offlineAt = 0;
    await softStep("offline: indicator shown, answers kept locally, not on the server", async () => {
      offlineAt = Date.now();
      await context.setOffline(true);
      await expect(page.locator(".alert").filter({ hasText: "No connection" }).first()).toBeVisible();
      await expect.soft(proctoringItem(page, "Network").locator(".status-text")).toHaveText("offline");
      await openQuestionOfType(page, "ESSAY");
      await answerCurrent(page, "ESSAY", offlineEssay);
      await expect(syncBadge(page)).toHaveText(/Saved locally|No connection/);
      await openQuestionOfType(page, "SHORT_TEXT");
      await answerCurrent(page, "SHORT_TEXT", offlineShort);
      await expect(syncBadge(page)).toHaveText(/Saved locally|No connection/);
      await sleep(8_000);
      const answers = await serverAnswers(sessionId);
      expect.soft(answers[world.questions.ESSAY.id].value, "server still has the online value while offline").toBe(ESSAY_BASE);
    }, "STUDENT-OFFLINE");

    await softStep("back online: reconnect notice, offline answers reach the server, NETWORK_LOST sent, notice is translated", async () => {
      await context.setOffline(false);
      await expect.soft(page.getByText("Connection restored. Answers have been synchronised.")).toBeVisible({ timeout: 20_000 });
      await waitFor(
        async () => {
          const answers = await serverAnswers(sessionId);
          return answers[world.questions.ESSAY.id]?.value === offlineEssay && answers[world.questions.SHORT_TEXT.id]?.value === offlineShort;
        },
        30_000,
        1_000,
        "offline edits on the server",
      );
      await expect.soft(syncBadge(page)).toHaveText(/Saved on the server/, { timeout: 20_000 });
      const lost = await waitFor(
        async () => net.sentEvents(offlineAt).find((event) => event.event_type === "NETWORK_LOST" && event.status === 200),
        30_000,
        1_000,
        "NETWORK_LOST sent after reconnect",
      );
      expect.soft(Math.abs(Date.parse(lost.started_at) - offlineAt), "NETWORK_LOST started_at ≈ moment the network was lost").toBeLessThan(3_000);
      await sleep(3_000);
      const raw = page.locator(".exam-runner").getByText("TECHNICAL_EVENTS");
      if ((await raw.count()) > 0) record("BUG", "UI-NOTICE-RAW-CODE", "the raw TECHNICAL_EVENTS code is still shown to the student");
      await expect.soft(raw, "regression BUG-14: no raw TECHNICAL_EVENTS").toHaveCount(0);
    }, "STUDENT-RECONNECT");

    await softStep("long session: > 2 access-token lifetimes, autosave keeps working, refresh via the HttpOnly cookie", async () => {
      const since = Date.now();
      await openQuestionOfType(page, "ESSAY");
      let text = offlineEssay;
      while (Date.now() - since < 165_000) {
        text += ".";
        await card(page).getByRole("textbox").fill(text);
        await waitSaved(page, 40_000);
        await expect(page.locator('input[name="password"]'), "login form must not appear").toHaveCount(0);
        await sleep(15_000);
      }
      const answers = await serverAnswers(sessionId);
      expect.soft(answers[world.questions.ESSAY.id].value).toBe(text);
      const refreshes = net.find("POST", /^\/auth\/refresh$/, since);
      const patches = net.find("PATCH", /\/answers$/, since);
      const heartbeats = net.find("POST", /\/heartbeat$/, since);
      record("INFO", "TOKEN-REFRESH", "long session network summary", {
        refreshes: refreshes.map((entry) => entry.status),
        patches: patches.map((entry) => entry.status),
        heartbeats: heartbeats.length,
      });
      expect.soft(refreshes.filter((entry) => entry.status === 200).length, "proactive refreshes").toBeGreaterThanOrEqual(2);
      expect.soft(refreshes.filter((entry) => entry.status !== 200), "failed refreshes").toEqual([]);
      for (const entry of refreshes) {
        expect.soft(entry.requestBody ?? "", "refresh sends no token in the body").not.toContain("refresh_token");
        const body = entry.responseBody ?? "";
        expect.soft(body, "refresh response carries no refresh token").not.toContain("refresh_token");
      }
      expect.soft(patches.filter((entry) => ![200, 401].includes(entry.status ?? 0)), "failed autosaves").toEqual([]);
      expect.soft(heartbeats.filter((entry) => entry.status !== 200).map((entry) => entry.status), "failed heartbeats").toEqual([]);
      expect.soft(heartbeats.length, "heartbeat every ~10 s").toBeGreaterThanOrEqual(12);
      const cookies = await context.cookies();
      const refreshCookie = cookies.find((cookie) => cookie.name === "proctoring_refresh");
      expect.soft(refreshCookie?.httpOnly, "refresh cookie is HttpOnly").toBe(true);
      expect.soft(refreshCookie?.secure, "refresh cookie is Secure").toBe(true);
      expect.soft(refreshCookie?.sameSite).toBe("Strict");
      expect.soft(refreshCookie?.path).toBe("/api/v1/auth");
      expect.soft(await page.evaluate(() => document.cookie), "refresh token not readable from JS").not.toContain("proctoring_refresh");
      await expect.soft(proctoringItem(page, "Network").locator(".status-text"), "WebSocket reconnected after token expiry").toHaveText("Online · connected to the proctor", { timeout: 30_000 });
      updateWorld((w) => {
        w.notes.mainEssay = text;
      });
    }, "STUDENT-TOKEN-REFRESH");

    await softStep("WebSocket: exam.time_sync with the attempt deadline right after auth.ok", async () => {
      const frames = net.ws.filter((entry) => entry.kind === "received" && entry.data);
      const types = frames.map((entry) => {
        try {
          return JSON.parse(entry.data!).type as string;
        } catch {
          return "?";
        }
      });
      const authOk = types.map((type, index) => (type === "auth.ok" ? index : -1)).filter((index) => index >= 0);
      expect(authOk.length, "auth.ok received").toBeGreaterThan(0);
      for (const index of authOk) expect.soft(types[index + 1], `frame after auth.ok #${index}`).toBe("exam.time_sync");
      const syncs = frames.filter((_, index) => types[index] === "exam.time_sync").map((entry) => JSON.parse(entry.data!));
      record("INFO", "WS-TIME-SYNC", "exam.time_sync frames", syncs.map((message) => message.payload));
      const running = syncs.find((message) => message.payload?.status === "IN_PROGRESS");
      expect(running, "exam.time_sync of the running attempt").toBeTruthy();
      expect(running.session_id).toBe(sessionId);
      expect(running.payload.server_time).toMatch(/Z$/);
      expect(Date.parse(running.payload.server_deadline)).toBe(Date.parse(detail.server_deadline));
    }, "WS-TIME-SYNC");

    await softStep("reload mid-exam: the session resumes with answers and timer intact", async () => {
      const before = await studentApi.must("GET", `/sessions/${sessionId}`);
      const essayOnServer = before.answers.find((answer: any) => answer.question_id === world.questions.ESSAY.id)?.value;
      const since = Date.now();
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      await goTo(page, EN.nav.exam);
      const row = assignmentRow(page, exam.title);
      await expect.soft(row).toContainText("In progress");
      await expect(assignmentButton(page, exam.title)).toHaveAccessibleName(`Resume: ${exam.title}`);
      await assignmentButton(page, exam.title).click();
      await expect(page.locator(".exam-runner")).toBeVisible({ timeout: 30_000 });
      await expect.soft(page.locator(".question-progress")).toHaveText("Answered 10 of 10");
      expect.soft(await inputValue(page, "ESSAY")).toBe(essayOnServer);
      const remaining = await timerMs(page);
      const expected = Date.parse(before.server_deadline) - Date.now();
      expect.soft(Math.abs(remaining - expected), `timer after reload ${remaining} vs ${expected}`).toBeLessThan(10_000);
      await sleep(8_000);
      const conflicts = net.find("POST", /\/events$/, since).filter((entry) => entry.status === 409);
      expect.soft(conflicts.map((entry) => entry.responseBody), "no EVENT_SEQUENCE_CONFLICT after reload").toEqual([]);
    }, "STUDENT-RELOAD");

    await softStep("second tab of the same attempt: neutral single-tab notice (Web Lock)", async () => {
      const second = await context.newPage();
      issues.watch(second, "second-tab");
      try {
        await second.goto("/");
        await expect(second.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
        await goTo(second, EN.nav.exam);
        await assignmentButton(second, exam.title).click();
        await expect(second.getByRole("heading", { name: "The exam is open in another tab" })).toBeVisible({ timeout: 15_000 });
        await expect.soft(second.locator(".exam-runner"), "the second tab does not run the attempt").toHaveCount(0);
      } finally {
        await second.close();
      }
    }, "STUDENT-SINGLE-TAB");

    await softStep("tab closed while offline: the IndexedDB answer is restored and synced after reopening (regression BUG-03)", async () => {
      const closedValue = `Astana (typed offline before the tab was closed ${Date.now()})`;
      await context.setOffline(true);
      await openQuestionOfType(page, "SHORT_TEXT");
      await answerCurrent(page, "SHORT_TEXT", closedValue);
      await expect(syncBadge(page)).toHaveText(/Saved locally|No connection/);
      await sleep(1_500);
      await page.close();
      await context.setOffline(false);
      const reopened = await context.newPage();
      issues.watch(reopened, "reopened");
      net.attach(reopened);
      await reopened.goto("/");
      await expect(reopened.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      await goTo(reopened, EN.nav.exam);
      await assignmentButton(reopened, exam.title).click();
      await expect(reopened.locator(".exam-runner")).toBeVisible({ timeout: 30_000 });
      page = reopened;
      const shown = await inputValue(page, "SHORT_TEXT");
      await sleep(12_000);
      const onServer = (await serverAnswers(sessionId))[world.questions.SHORT_TEXT.id]?.value;
      if (shown !== closedValue || onServer !== closedValue) {
        record("BUG", "OFFLINE-QUEUE-NOT-RESUMED", "Answers saved offline in IndexedDB are not shown/synchronised when the exam is reopened", {
          typedOffline: closedValue,
          shownAfterReopen: shown,
          serverAfter12s: onServer,
        });
      }
      expect.soft(shown, "UI shows the locally saved (newer) answer after reopening").toBe(closedValue);
      expect.soft(onServer, "pending IndexedDB answer is synchronised after reopening").toBe(closedValue);
      await openQuestionOfType(page, "SHORT_TEXT");
      await answerCurrent(page, "SHORT_TEXT", "Astana");
      await waitSaved(page);
    }, "OFFLINE-QUEUE-NOT-RESUMED");

    await softStep("version conflict (answer changed elsewhere): dialog lets the student keep their answer", async () => {
      const questionId = world.questions.FILL_IN_THE_BLANK.id;
      const current = (await serverAnswers(sessionId))[questionId];
      const external = await studentApi.patch(`/sessions/${sessionId}/answers`, {
        question_id: questionId,
        value: "h2o (other device)",
        expected_version: current.version,
        idempotency_key: crypto.randomUUID(),
      });
      expect(external.status, external.text).toBe(200);
      await openQuestionOfType(page, "FILL_IN_THE_BLANK");
      await answerCurrent(page, "FILL_IN_THE_BLANK", "H2O (this tab)");
      const dialog = page.locator("dialog.conflict-dialog");
      await expect(dialog).toBeVisible({ timeout: 20_000 });
      await expect.soft(dialog).toContainText("H2O (this tab)");
      await expect.soft(dialog).toContainText("h2o (other device)");
      await dialog.getByRole("button", { name: "Keep mine" }).click();
      await expect(dialog).toBeHidden();
      await waitFor(async () => (await serverAnswers(sessionId))[questionId]?.value === "H2O (this tab)", 20_000, 1_000, "kept answer on server");
      await answerCurrent(page, "FILL_IN_THE_BLANK", "H2O");
      await waitSaved(page);
    }, "UI-CONFLICT-DIALOG");

    await softStep("submit with confirmation → result view without risk score → My results", async () => {
      const response = await submitFromRunner(page);
      expect(response.status()).toBe(200);
      const submitted = await response.json();
      expect.soft(submitted.score_earned, "AFTER_GRADING with open answers: score hidden from the student").toBeNull();
      const result = page.locator("section.result-card");
      await expect(result).toBeVisible({ timeout: 20_000 });
      await expect.soft(result.locator("h3")).toHaveText("Exam finished");
      await expect.soft(result, "result view must not show a risk score").not.toContainText(/risk/i);
      await expect.soft(result.locator('[role="meter"]')).toHaveCount(0);
      await expect.soft(result, "grading status is localised (regression BUG-13)").not.toContainText("PENDING_MANUAL");
      record("INFO", "RESULT-VIEW", "result view text", await result.innerText());
      await result.getByRole("button", { name: "My results" }).click();
      await expect(page.locator("main h1", { hasText: "My results" })).toBeVisible();
      const attempt = page.locator("article.result-item").filter({ has: page.getByRole("heading", { name: exam.title }) });
      // The essay waits for the teacher; episodes marked during the attempt (offline, reload,
      // simulated camera) only add a notice and never hold the score.
      await expect.soft(attempt).toContainText("The result will appear after your teacher has reviewed the answers.");
      if (submitted.awaiting_proctor_review) {
        await expect.soft(attempt).toContainText("Proctoring marked episodes that a proctor is checking.");
      }
    }, "STUDENT-SUBMIT");

    await softStep("server: COMPLETED, answers locked, automatic grading of the 7 closed questions (regression BUG-01)", async () => {
      const final = await studentApi.must("GET", `/sessions/${sessionId}`);
      expect(final.status).toBe("COMPLETED");
      expect.soft(final.exam.questions, "no question content after submit").toEqual([]);
      const locked = await studentApi.req("PATCH", `/sessions/${sessionId}/answers`, {
        question_id: world.questions.ESSAY.id,
        value: "changed after submit",
        expected_version: 99,
        idempotency_key: `after-submit-${Date.now()}`,
      });
      expect.soft(locked.status, "answers are locked after submit").toBe(409);
      const grading = await apiAs(loadWorld().users.teacher).must("GET", `/sessions/${sessionId}/grading`);
      record("INFO", "AUTO-GRADING", "grading view after submit", {
        score_earned: grading.session.score_earned,
        score_possible: grading.session.score_possible,
        grading_status: grading.session.grading_status,
        items: grading.items.map((item: any) => `${item.question_type}:${item.awarded_points}/${item.max_points}${item.requires_manual_grading ? " (manual)" : ""}`),
      });
      expect.soft(grading.session.score_possible).toBe(TOTAL_POINTS);
      expect.soft(grading.session.grading_status).toBe("PENDING_MANUAL");
      if (grading.session.score_earned !== AUTO_POINTS) {
        record("BUG", "AUTO-GRADING-CANONICAL", "Correct UI answers are not all graded as correct", {
          score_earned: grading.session.score_earned,
          expected: AUTO_POINTS,
          wrong: grading.items.filter((item: any) => !item.manual && item.awarded_points !== item.max_points).map((item: any) => item.question_type),
        });
      }
      expect.soft(grading.session.score_earned, "all 7 auto-gradable answers were correct").toBe(AUTO_POINTS);
    }, "STUDENT-GRADING");

    await test.step("network summary", async () => {
      await test.info().attach("network-summary.json", { body: JSON.stringify(net.summary(), null, 2), contentType: "application/json" });
      await test.info().attach("events-sent.json", { body: JSON.stringify(net.sentEvents(), null, 2), contentType: "application/json" });
    });
  });
});
