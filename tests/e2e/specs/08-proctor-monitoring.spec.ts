import crypto from "node:crypto";

import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { sleep, waitFor } from "../helpers/api";
import { newAppContext } from "../helpers/browsers";
import { passConsent, passIdentity, passSystemCheck, startExam, startFromRules, submitFromRunner } from "../helpers/exam";
import { record } from "../helpers/findings";
import { ensureMainSession, ensurePhoneSession, findIncident } from "../helpers/flows";
import { IssueCollector } from "../helpers/monitor";
import { apiAs, ensureAdminExam, ensureAssigned, ensureExam, ensureReady, ensureStaff, ensureUser, examOptions } from "../helpers/seed";
import { loadWorld, updateWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { EN, bodyText, goTo, nav, uiLogin } from "../helpers/ui";

async function proctorLogin(page: Page): Promise<void> {
  const proctor = await ensureUser("proctor");
  await uiLogin(page, proctor.email, proctor.password);
  await goTo(page, EN.nav.monitoring);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** "Session review" queue (ReviewQueue): the rows are buttons with the student and the exam. */
function reviewRow(page: Page, studentName: string, examTitle: string): Locator {
  return page.locator("ul.queue-list button.queue-row").filter({ hasText: studentName }).filter({ hasText: examTitle });
}

/**
 * Session review of one attempt: picks an incident in "All events" (optionally only one whose
 * state badge reads `state`, e.g. "Pending" / "Unclear") and returns the incident card.
 */
async function selectReviewIncident(page: Page, title: RegExp, state?: string): Promise<Locator> {
  const events = page.locator("section.event-list-card");
  await expect(events).toBeVisible({ timeout: 20_000 });
  let item = events.getByRole("button", { name: title });
  if (state) item = item.filter({ has: page.locator(".event-status", { hasText: state }) });
  item = item.first();
  await item.click();
  await expect(item).toHaveAttribute("aria-pressed", "true");
  const card = page.locator("section.incident-card");
  await expect(card.getByRole("heading", { level: 2 })).toHaveText(title);
  return card;
}

/**
 * The monitor shows students as tiles by default; "List view" → "Table" switches to the sessions
 * table with the "Open" / "Selected" buttons (the choice is kept in localStorage).
 */
async function showTable(page: Page): Promise<void> {
  const table = page.getByRole("group", { name: "List view" }).getByRole("button", { name: "Table", exact: true });
  await table.click();
  await expect(table).toHaveAttribute("aria-pressed", "true");
}

async function openSession(page: Page, examTitle: string, studentName: string): Promise<Locator> {
  const select = page.getByLabel("Exam", { exact: true }).first();
  await expect(select.locator("option", { hasText: examTitle }).first()).toBeAttached({ timeout: 20_000 });
  const label = (await select.locator("option").allInnerTexts()).find((text) => text.startsWith(`${examTitle} ·`) || text === examTitle);
  await select.selectOption({ label: label ?? examTitle });
  await showTable(page);
  const row = page.locator("table tbody tr").filter({ hasText: studentName });
  await expect(row.first()).toBeVisible({ timeout: 30_000 });
  await row.first().getByRole("button", { name: /^Open|Selected/ }).click();
  const panel = page.locator(".session-panel");
  await expect(panel.getByRole("heading", { name: `Session: ${studentName}` })).toBeVisible();
  return panel;
}

test.describe("08 — proctor: monitoring, review, evidence, identity, live controls", () => {
  test("finished sessions: incidents (academic vs technical), risk factors, review, identity photo, evidence playback", async ({ page }) => {
    test.setTimeout(8 * 60_000);
    const mainSessionId = await ensureMainSession();
    const phoneSessionId = await ensurePhoneSession();
    const world = loadWorld();
    const student = world.users.student;
    const student2 = world.users.student2;
    const proctorApi = apiAs(world.users.proctor);
    await proctorLogin(page);

    let panel: Locator = page.locator(".session-panel");
    await softStep("exam picker lists only the exams where the proctor is staff; open the main session", async () => {
      const picker = page.getByLabel("Exam", { exact: true }).first();
      await expect(picker.locator("option", { hasText: world.exams.idcheck.title }).first()).toBeAttached({ timeout: 20_000 });
      const options = await picker.locator("option").allInnerTexts();
      expect.soft(options.join("|")).toContain(world.exams.idcheck.title);
      expect.soft(options.join("|"), "not staff on the one-minute exam").not.toContain("E2E One-minute exam");
      panel = await openSession(page, world.exams.idcheck.title, student.full_name);
      await expect.soft(panel.locator(".live-chip")).toContainText("Live updates connected", { timeout: 20_000 });
    }, "MONITOR-OPEN-SESSION");

    await softStep("technical incidents (NETWORK_LOST) are listed apart and are not in the review queue", async () => {
      const incidents = await proctorApi.must("GET", `/incidents?session_id=${mainSessionId}`);
      const technical = incidents.filter((incident: any) => incident.kind === "TECHNICAL");
      record("INFO", "MAIN-INCIDENTS", "incidents of the main session", incidents.map((incident: any) => `${incident.kind}:${incident.primary_event_type}:${incident.status}:${incident.severity}`));
      if (technical.length > 0) {
        await expect(panel.getByRole("heading", { name: "Technical events" })).toBeVisible();
        expect.soft(technical.every((incident: any) => incident.status === "AUTO_GROUPED" && incident.reviewable === false)).toBe(true);
        const queue = await proctorApi.must("GET", `/incidents?status=NEEDS_REVIEW&session_id=${mainSessionId}`);
        expect.soft(queue.filter((incident: any) => incident.kind === "TECHNICAL"), "technical incidents never need review").toEqual([]);
      }
    }, "MONITOR-TECHNICAL");

    await softStep("risk: score with contributing factors (regression BUG-08: factors kept, sum = score)", async () => {
      const risk = await proctorApi.must("GET", `/sessions/${mainSessionId}/risk`);
      record("INFO", "MAIN-RISK", "risk of the main session", risk);
      if (Number(risk.score) > 0) {
        expect.soft(risk.factors.length, "risk > 0 has factors").toBeGreaterThan(0);
        const sum = risk.factors.reduce((acc: number, factor: any) => acc + Number(factor.contribution ?? factor.weight ?? 0), 0);
        expect.soft(Math.abs(sum - Number(risk.score)), `sum of contributions ${sum} vs score ${risk.score}`).toBeLessThan(0.02);
      }
    }, "MONITOR-RISK");

    await softStep("confirm an academic incident with a rationale (it is appealed in 10)", async () => {
      const incidents = await proctorApi.must("GET", `/incidents?session_id=${mainSessionId}&status=NEEDS_REVIEW`);
      const target = incidents.find((incident: any) => incident.kind !== "TECHNICAL");
      expect(target, "an academic incident awaiting review").toBeTruthy();
      const buttons = panel.locator("section").filter({ has: page.getByRole("heading", { name: "Session incidents" }) }).locator("ul.incident-list button");
      const count = await buttons.count();
      let reviewed: any = null;
      for (let index = 0; index < count && !reviewed; index += 1) {
        await buttons.nth(index).click();
        const form = panel.locator("section.review-card");
        if (!(await form.getByRole("radio", { name: "Confirm the violation" }).isVisible().catch(() => false))) continue;
        await form.getByRole("radio", { name: "Confirm the violation" }).check();
        await form.getByLabel("Rationale", { exact: true }).fill("E2E: the student copied text during the exam (confirmed).");
        const [response] = await Promise.all([
          page.waitForResponse((r) => /\/incidents\/[^/]+\/review$/.test(r.url())),
          form.getByRole("button", { name: "Save the decision" }).click(),
        ]);
        expect(response.status(), await bodyText(response)).toBe(200);
        reviewed = await response.json();
      }
      expect(reviewed, "an incident was confirmed in the UI").toBeTruthy();
      await expect(panel.getByText(/Decision saved/)).toBeVisible();
      updateWorld((w) => {
        w.notes.confirmedIncidentId = reviewed.id ?? reviewed.incident_id;
      });
    }, "MONITOR-REVIEW-CONFIRM");

    await softStep("identity photo: shown through /api/v1/media with the liveness result; verify it", async () => {
      const section = panel.locator("section").filter({ has: page.getByRole("heading", { name: "Identity check photos" }) });
      await expect(section).toBeVisible();
      await expect.soft(section).toContainText("Movement check not passed");
      await section.getByRole("button", { name: "Show photo" }).first().click();
      const image = section.locator("img").first();
      await expect(image).toBeVisible();
      expect(await image.getAttribute("src")).toMatch(/^\/api\/v1\/media\//);
      await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth), { message: "identity photo rendered" }).toBeGreaterThan(0);
      await section.getByLabel("Decision rationale", { exact: true }).fill("E2E: the face matches the student record.");
      const [response] = await Promise.all([
        page.waitForResponse((r) => /\/identity-checks\/[^/]+\/review$/.test(r.url())),
        section.getByRole("button", { name: "Verify identity" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      const report = await apiAs(world.users.teacher).must("GET", `/reports/sessions/${mainSessionId}`);
      expect.soft(report.identity_status).toBe("VERIFIED");
    }, "MONITOR-IDENTITY-VERIFY");

    await softStep("evidence clip of the phone session plays in the page (same-origin media, Range) — regression BUG-11", async () => {
      panel = await openSession(page, world.exams.simple.title, student2.full_name);
      const evidence = panel.locator("section").filter({ has: page.getByRole("heading", { name: "Evidence" }) });
      await expect(evidence).toBeVisible();
      await evidence.getByRole("button", { name: "Watch recording" }).first().click();
      const video = evidence.locator("video").first();
      await expect(video).toBeVisible();
      const src = (await video.getAttribute("src")) ?? "";
      expect(src).toMatch(/^\/api\/v1\/media\//);
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState), { message: "video metadata loaded", timeout: 20_000 }).toBeGreaterThanOrEqual(1);
      const range = await page.evaluate(async (url) => {
        const response = await fetch(url, { headers: { Range: "bytes=0-99" } });
        return { status: response.status, acceptRanges: response.headers.get("accept-ranges"), type: response.headers.get("content-type"), cache: response.headers.get("cache-control"), length: (await response.arrayBuffer()).byteLength };
      }, src);
      expect.soft(range.status, "Range request").toBe(206);
      expect.soft(range.length).toBe(100);
      expect.soft(range.type).toMatch(/^video\/(webm|mp4)/);
      expect.soft(range.cache ?? "").toContain("no-store");
      await expect.soft(evidence.getByRole("link", { name: "Download" }).first()).toBeVisible();
      const invalid = await page.evaluate(async () => (await fetch("/api/v1/media/not-a-token")).status);
      expect.soft(invalid, "invalid media token → 404").toBe(404);
    }, "MONITOR-EVIDENCE-PLAYBACK");

    await softStep("Session review (queue → attempt): the phone incident; INCONCLUSIVE can be reviewed again (regression BUG-12)", async () => {
      const incidentId = String(loadWorld().notes.phoneIncidentId ?? "");
      const incidents = await proctorApi.must("GET", `/incidents?session_id=${phoneSessionId}&status=NEEDS_REVIEW`);
      const phone = incidents.find((incident: any) => incident.id === incidentId) ?? incidents.find((incident: any) => incident.primary_event_type === "PHONE_DETECTED");
      expect(phone, "phone incident awaiting review").toBeTruthy();
      await goTo(page, EN.nav.review);
      await expect(page.getByRole("heading", { level: 1, name: "Session review" })).toBeVisible();
      const buckets = page.getByRole("group", { name: "Review state" });
      await expect(buckets.getByRole("button", { name: "Awaiting decision", exact: true }), "default filter").toHaveAttribute("aria-pressed", "true");
      await page.getByLabel("Exam", { exact: true }).selectOption({ label: world.exams.simple.title });
      await reviewRow(page, student2.full_name, world.exams.simple.title).first().click();
      await expect(page.locator(".review-header h1")).toHaveText(student2.full_name);
      let card = await selectReviewIncident(page, /Phone in view/i, "Pending");
      await card.getByLabel("Proctor's comment", { exact: true }).fill("E2E: the object is not clearly a phone.");
      // "Mark as inconclusive" sits behind the "Other decisions" disclosure.
      await card.locator("details.more-decisions > summary", { hasText: "Other decisions" }).click();
      const [inconclusive] = await Promise.all([
        page.waitForResponse((r) => /\/incidents\/[^/]+\/review$/.test(r.url()) && r.request().method() === "POST"),
        card.getByRole("button", { name: "Mark as inconclusive" }).click(),
      ]);
      expect(inconclusive.status(), await bodyText(inconclusive)).toBe(200);
      // The attempt may hold more than one phone incident: follow the one decided in the UI.
      const reviewedId = new URL(inconclusive.url()).pathname.split("/").slice(-2)[0];
      await expect(card.getByText("Decision saved: inconclusive.")).toBeVisible();
      expect((await findIncident(proctorApi, phoneSessionId, reviewedId)).status).toBe("INCONCLUSIVE");
      // The queue filter "Inconclusive" lists the attempt; the incident can be decided again there.
      await page.locator(".review-header nav.breadcrumbs").getByRole("button", { name: "Session review" }).click();
      await buckets.getByRole("button", { name: "Inconclusive", exact: true }).click();
      await expect(buckets.getByRole("button", { name: "Inconclusive", exact: true })).toHaveAttribute("aria-pressed", "true");
      await page.getByLabel("Exam", { exact: true }).selectOption({ label: world.exams.simple.title });
      await reviewRow(page, student2.full_name, world.exams.simple.title).first().click();
      card = await selectReviewIncident(page, /Phone in view/i, "Unclear");
      await expect(card.getByRole("button", { name: "False positive" }), "an INCONCLUSIVE incident can be reviewed again").toBeVisible();
      await card.getByLabel("Proctor's comment", { exact: true }).fill("E2E: second look — a calculator, not a phone.");
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/incidents/${reviewedId}/review`)),
        card.getByRole("button", { name: "False positive" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      expect((await findIncident(proctorApi, phoneSessionId, reviewedId)).status).toBe("REJECTED");
    }, "UI-INCONCLUSIVE-NOT-REVIEWABLE");

    await softStep("review and evidence access are audited", async () => {
      const admin = (await import("../helpers/api")).ApiClient.admin();
      for (const action of ["incident.reviewed", "media.accessed", "identity.reviewed"]) {
        const rows = await admin.must("GET", `/admin/audit-logs?action=${action}&limit=5`);
        expect.soft(rows.length, `audit ${action}`).toBeGreaterThan(0);
      }
    });
  });

  test("live session: identity reject → recapture, message + acknowledgement, manual incident, escalation, termination", async ({ page, browser }) => {
    test.setTimeout(12 * 60_000);
    const teacher = apiAs(await ensureReady("teacher"));
    const proctor = await ensureUser("proctor");
    const student2 = await ensureUser("student2");
    const exam = await ensureExam(teacher, "live", examOptions("live"));
    await ensureAssigned(teacher, exam.id, [student2.id]);
    await ensureStaff(teacher, exam.id, [proctor.id], "PROCTOR");
    const proctorApi = apiAs(proctor);

    const studentContext = await newAppContext(browser);
    const studentPage = await studentContext.newPage();
    const studentIssues = new IssueCollector();
    studentIssues.watch(studentPage, "live-student");
    let sessionId = "";
    try {
      await test.step("student2 starts the live exam (identity photo with the liveness skip)", async () => {
        await uiLogin(studentPage, student2.email, student2.password);
        sessionId = await startFromRules(studentPage, exam.title);
        updateWorld((w) => {
          w.sessions.live = sessionId;
        });
        await passConsent(studentPage);
        await passSystemCheck(studentPage);
        await passIdentity(studentPage);
        await startExam(studentPage);
      });

      await proctorLogin(page);
      await softStep("“Live now” overview (GET /proctor/live): the running attempt is listed across exams", async () => {
        const live = await proctorApi.must("GET", "/proctor/live");
        const liveExam = live.exams.find((item: any) => item.exam_id === exam.id);
        expect(liveExam, "exam in /proctor/live").toBeTruthy();
        expect(liveExam.active_sessions).toBeGreaterThanOrEqual(1);
        expect(live.sessions.map((item: any) => item.session_id)).toContain(sessionId);
        expect(live.server_time).toMatch(/Z$/);
        const overview = page.locator("section.live-overview");
        await expect(overview.getByRole("heading", { name: "Live now" })).toBeVisible();
        // The running exams are chips ("<title> · online: N …"); a chip opens the exam in the monitor.
        const chip = overview.getByRole("button", { name: new RegExp(escapeRegExp(exam.title)) });
        await expect(chip).toBeVisible({ timeout: 30_000 });
        await chip.click();
        await expect(chip, "the chip of the open exam is marked as current").toHaveAttribute("aria-current", "true");
        await expect(page.locator(".live-header h1")).toHaveText(exam.title);
        await showTable(page);
        await expect(page.locator("table tbody tr").filter({ hasText: student2.full_name }).first()).toBeVisible({ timeout: 20_000 });
        const student = await apiAs(student2).get("/proctor/live");
        expect.soft(student.status, "students have no access to the overview").toBe(403);
      }, "LIVE-OVERVIEW");
      let panel = await openSession(page, exam.title, student2.full_name);
      await expect.soft(panel.locator(".live-chip")).toContainText("Live updates connected", { timeout: 20_000 });

      await softStep("identity: reject → the student gets the recapture form → new photo → verify", async () => {
        const section = panel.locator("section").filter({ has: page.getByRole("heading", { name: "Identity check photos" }) });
        await section.getByLabel("Decision rationale", { exact: true }).fill("E2E: the face is not recognisable, please retake.");
        const [rejected] = await Promise.all([
          page.waitForResponse((r) => /\/identity-checks\/[^/]+\/review$/.test(r.url())),
          section.getByRole("button", { name: "Reject and request a new photo" }).click(),
        ]);
        expect(rejected.status(), await bodyText(rejected)).toBe(200);
        const form = studentPage.locator("section").filter({ has: studentPage.getByRole("heading", { name: "New photo for identity check" }) });
        await expect(form, "recapture request reaches the student (WebSocket notice)").toBeVisible({ timeout: 30_000 });
        await passIdentity(studentPage, form);
        await expect(studentPage.locator(".exam-runner"), "the exam continues").toBeVisible();
        const status = await apiAs(student2).must("GET", `/me/sessions/${sessionId}/identity-status`);
        expect.soft(status.status).toBe("CAPTURED");
        await expect(section.getByRole("button", { name: "Verify identity" })).toBeVisible({ timeout: 30_000 });
        await section.getByLabel("Decision rationale", { exact: true }).fill("E2E: the new photo matches.");
        await Promise.all([
          page.waitForResponse((r) => /\/identity-checks\/[^/]+\/review$/.test(r.url()) && r.status() === 200),
          section.getByRole("button", { name: "Verify identity" }).click(),
        ]);
      }, "LIVE-IDENTITY-RECAPTURE");

      await softStep("message to the student: shown on the exam screen, acknowledged, read receipt for the proctor", async () => {
        const text = `Please keep your face in view (E2E ${Date.now()})`;
        const messages = panel.locator("section").filter({ has: page.getByRole("heading", { name: "Messages to the student" }) });
        await messages.getByLabel("Message text", { exact: true }).fill(text);
        const [sent] = await Promise.all([
          page.waitForResponse((r) => /\/sessions\/[^/]+\/messages$/.test(r.url()) && r.request().method() === "POST"),
          messages.getByRole("button", { name: "Send message" }).click(),
        ]);
        expect(sent.status(), await bodyText(sent)).toBe(201);
        await expect(messages.getByText("Message sent.")).toBeVisible();
        await expect(messages).toContainText("not read yet");
        const alert = studentPage.locator(".proctor-messages .alert").filter({ hasText: text });
        await expect(alert, "student sees the message live").toBeVisible({ timeout: 30_000 });
        await expect(alert).toContainText("Message from the proctor");
        await Promise.all([
          studentPage.waitForResponse((r) => /\/messages\/[^/]+\/ack$/.test(r.url()) && r.status() < 300),
          alert.getByRole("button", { name: "Got it" }).click(),
        ]);
        await expect(alert).toBeHidden();
        await expect(messages, "read receipt").toContainText(/read \d/, { timeout: 30_000 });
      }, "LIVE-MESSAGE-ACK");

      let manualId = "";
      await softStep("manual incident: PROCTOR_MANUAL event with a negative sequence number", async () => {
        const control = panel.locator("section.control-card");
        await control.getByLabel("What is observed", { exact: true }).fill("Second person entered the room (E2E)");
        await control.getByLabel("Severity", { exact: true }).selectOption("high");
        await control.getByLabel("Comment (optional)", { exact: true }).fill("Seen on the camera at the start of question 2.");
        const [response] = await Promise.all([
          page.waitForResponse((r) => /\/sessions\/[^/]+\/incidents$/.test(r.url()) && r.request().method() === "POST"),
          control.getByRole("button", { name: "Create incident" }).click(),
        ]);
        expect(response.status(), await bodyText(response)).toBe(201);
        const incident = await response.json();
        manualId = incident.id;
        expect.soft(incident.kind).toBe("MANUAL");
        expect.soft(incident.status).toBe("NEEDS_REVIEW");
        await expect(control.getByText("The incident has been created and awaits a decision.")).toBeVisible();
        const events = await proctorApi.must("GET", `/sessions/${sessionId}/events?types=PROCTOR_MANUAL`);
        expect(events.length).toBeGreaterThan(0);
        expect.soft(events.every((event: any) => event.sequence_number < 0), `server events have negative sequence numbers: ${events.map((event: any) => event.sequence_number)}`).toBe(true);
        const sync = await apiAs(student2).must("GET", `/sessions/${sessionId}/sync-state`);
        expect.soft(sync.last_confirmed_event_sequence, "sync-state counts only client (positive) numbers").toBeGreaterThanOrEqual(0);
        updateWorld((w) => {
          w.notes.manualIncidentId = manualId;
        });
      }, "LIVE-MANUAL-INCIDENT");

      await softStep("escalate the manual incident to the exam committee (monitor → “Open review” → Session review)", async () => {
        // The side panel of the monitor links to the review of the same attempt.
        await page.locator("aside.live-side").getByRole("button", { name: "Open review" }).click();
        await expect(page.locator(".review-header h1")).toHaveText(student2.full_name, { timeout: 20_000 });
        await expect(nav(page).getByRole("button", { name: EN.nav.review, exact: true })).toHaveAttribute("aria-current", "page");
        const card = await selectReviewIncident(page, /Second person entered the room/);
        // Escalation is a disclosure below the decision buttons ("Escalate" → recipient, comment).
        await card.locator("details.more-decisions > summary", { hasText: /^Escalate$/ }).click();
        await expect(card.getByRole("radio", { name: "To the exam committee" }), "the committee is the default recipient").toBeChecked();
        await card.getByLabel("Comment for the recipient", { exact: true }).fill("E2E: please decide — possible outside help.");
        const [response] = await Promise.all([
          page.waitForResponse((r) => /\/incidents\/[^/]+\/escalate$/.test(r.url())),
          card.getByRole("button", { name: "Escalate", exact: true }).click(),
        ]);
        expect(response.status(), await bodyText(response)).toBe(200);
        expect(response.url(), "the manual incident is escalated").toContain(`/incidents/${manualId}/escalate`);
        await expect.soft(card.getByText("The incident has been escalated.")).toBeVisible();
        await expect.soft(card, "the card shows the escalation").toContainText("Escalated: To the exam committee.");
        const incident = await findIncident(proctorApi, sessionId, manualId);
        expect(incident.escalated_to).toBe("COMMITTEE");
      }, "LIVE-ESCALATE");

      await test.step("back to the monitor: the same session panel", async () => {
        await goTo(page, EN.nav.monitoring);
        panel = await openSession(page, exam.title, student2.full_name);
        await expect.soft(panel.locator(".live-chip")).toContainText("Live updates connected", { timeout: 20_000 });
      });

      await softStep("live status: the student goes offline → the proctor sees “Temporarily offline”, then “In progress” without reloading (regression BUG-15)", async () => {
        const heading = panel.locator(".panel-heading");
        await expect(heading).toContainText("In progress");
        const offlineAt = Date.now();
        await studentContext.setOffline(true);
        // Sent while the student's socket is down: it must show up after the reconnect (resync).
        const offlineText = `Sent while you were offline (E2E ${Date.now()})`;
        const messages = panel.locator("section").filter({ has: page.getByRole("heading", { name: "Messages to the student" }) });
        await messages.getByLabel("Message text", { exact: true }).fill(offlineText);
        const [sent] = await Promise.all([
          page.waitForResponse((r) => /\/sessions\/[^/]+\/messages$/.test(r.url()) && r.request().method() === "POST"),
          messages.getByRole("button", { name: "Send message" }).click(),
        ]);
        expect(sent.status(), await bodyText(sent)).toBe(201);
        await expect(heading).toContainText("Temporarily offline", { timeout: 150_000 });
        record("INFO", "LIVE-TEMP-OFFLINE", `proctor saw TEMP_OFFLINE ${Math.round((Date.now() - offlineAt) / 1000)} s after the student went offline`);
        const backAt = Date.now();
        await studentContext.setOffline(false);
        await expect(heading).toContainText("In progress", { timeout: 60_000 });
        record("INFO", "LIVE-BACK-ONLINE", `proctor saw IN_PROGRESS ${Math.round((Date.now() - backAt) / 1000)} s after reconnection`);
        const missed = studentPage.locator(".proctor-messages .alert").filter({ hasText: offlineText });
        await expect(missed, "message sent during the outage appears after the reconnect").toBeVisible({ timeout: 45_000 });
        await missed.getByRole("button", { name: "Got it" }).click();
      }, "LIVE-STATUS-PUSH");

      await softStep("terminate with a reason: the student's attempt closes immediately", async () => {
        const control = panel.locator("section.control-card");
        await control.getByRole("button", { name: "End session…" }).click();
        const dialog = page.getByRole("dialog", { name: `End the session of ${student2.full_name}?` });
        await expect(dialog).toBeVisible();
        await dialog.getByLabel("Reason for ending", { exact: true }).fill("short");
        await dialog.getByRole("button", { name: "End session", exact: true }).click();
        await expect.soft(dialog.getByText("Enter a reason of at least 10 characters."), "reason shorter than 10 characters is refused").toBeVisible();
        const reason = "E2E: a second person helped the student during the exam";
        await dialog.getByLabel("Reason for ending", { exact: true }).fill(reason);
        const [response] = await Promise.all([
          page.waitForResponse((r) => /\/sessions\/[^/]+\/terminate$/.test(r.url())),
          dialog.getByRole("button", { name: "End session", exact: true }).click(),
        ]);
        expect(response.status(), await bodyText(response)).toBe(200);
        const body = await response.json();
        expect(body.status).toBe("TERMINATED");
        expect(body.termination_reason).toBe(reason);
        await expect(studentPage.getByText(/The attempt was ended early/), "student UI closes the attempt").toBeVisible({ timeout: 30_000 });
        await expect(studentPage.locator(".exam-runner")).toHaveCount(0);
        await expect.soft(panel, "proctor panel shows the reason").toContainText(reason, { timeout: 20_000 });
        const report = await apiAs(loadWorld().users.teacher).must("GET", `/reports/sessions/${sessionId}`);
        expect.soft(report.termination_reason).toBe(reason);
        expect.soft(report.status).toBe("TERMINATED");
      }, "LIVE-TERMINATE");
    } finally {
      await studentIssues.finish(test.info());
      expect.soft(studentIssues.log.pageErrors, "student page errors").toEqual([]);
      await studentContext.close();
      await sleep(100);
    }
    void waitFor;
  });

  test("mode “Review of recordings”: live controls refused while the attempt runs (409), review after it ends", async ({ page, browser }) => {
    test.setTimeout(8 * 60_000);
    const world = loadWorld();
    const policyId = world.notes.recordedPolicyId as string | undefined;
    test.skip(!policyId, "RECORDED_REVIEW policy was not created by 02-admin-policies");
    const proctor = await ensureUser("proctor");
    const student3 = await ensureUser("student3");
    const exam = await ensureAdminExam("recorded", { title: `E2E Recorded-review exam ${world.runId}`, policyId, studentIds: [student3.id], proctorIds: [proctor.id] });
    const proctorApi = apiAs(proctor);
    const studentContext = await newAppContext(browser);
    const studentPage = await studentContext.newPage();
    let sessionId = "";
    let incidentId = "";
    try {
      await test.step("student3 starts the exam and leaves the tab (academic browser events)", async () => {
        const user = loadWorld().users.student3;
        await uiLogin(studentPage, user.email, user.password, { totpSecret: user.totpSecret });
        sessionId = await startFromRules(studentPage, exam.title);
        updateWorld((w) => {
          w.sessions.recorded = sessionId;
        });
        await passConsent(studentPage);
        await passSystemCheck(studentPage);
        await startExam(studentPage);
        await studentPage.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await sleep(2_500);
        await studentPage.evaluate(() => {
          delete (document as unknown as Record<string, unknown>).hidden;
          document.dispatchEvent(new Event("visibilitychange"));
        });
        const incident = await waitFor(async () => {
          const list = await proctorApi.must("GET", `/incidents?session_id=${sessionId}`);
          return list.find((item: any) => item.kind !== "TECHNICAL");
        }, 60_000, 2_000, "academic incident of the recorded-review session");
        incidentId = incident.id;
      });

      await softStep("API: messages, manual incident, escalation, termination → 409 LIVE_PROCTORING_DISABLED; review → 409 REVIEW_AFTER_EXAM", async () => {
        const checks: Array<[string, string, unknown, string]> = [
          ["POST", `/sessions/${sessionId}/messages`, { body: "E2E: are you there?" }, "LIVE_PROCTORING_DISABLED"],
          ["POST", `/sessions/${sessionId}/incidents`, { title: "E2E manual note", severity: "low", note: "recorded review" }, "LIVE_PROCTORING_DISABLED"],
          ["POST", `/incidents/${incidentId}/escalate`, { to: "COMMITTEE", note: "E2E escalation" }, "LIVE_PROCTORING_DISABLED"],
          ["POST", `/sessions/${sessionId}/terminate`, { reason: "E2E: attempt to end the session early" }, "LIVE_PROCTORING_DISABLED"],
          ["POST", `/incidents/${incidentId}/review`, { decision: "CONFIRMED", rationale: "E2E: decision during the attempt", idempotency_key: crypto.randomUUID() }, "REVIEW_AFTER_EXAM"],
        ];
        const results: string[] = [];
        for (const [method, path, body, code] of checks) {
          const response = await proctorApi.req(method, path, body);
          results.push(`${method} ${path.replace(/[0-9a-f-]{36}/g, "{id}")} → ${response.status} ${response.json?.detail?.code ?? ""}`);
          expect.soft(response.status, `${method} ${path}`).toBe(409);
          expect.soft(response.json?.detail?.code, `${method} ${path}`).toBe(code);
        }
        record("INFO", "RECORDED-REVIEW-409", "live actions during a recorded-review attempt", results);
        expect((await apiAs(student3).must("GET", `/sessions/${sessionId}`)).status, "the attempt keeps running").toBe("IN_PROGRESS");
      }, "RECORDED-REVIEW-API");

      await softStep("UI: the session panel explains the mode and offers no live controls or decisions", async () => {
        await proctorLogin(page);
        const panel = await openSession(page, exam.title, student3.full_name);
        await expect(panel).toContainText("Review of recordings: there is no live monitoring.");
        await expect(panel.locator("section.control-card"), "no manual incident / termination").toHaveCount(0);
        const messages = panel.locator("section").filter({ has: page.getByRole("heading", { name: "Messages to the student" }) });
        await expect(messages.getByLabel("Message text", { exact: true }), "no message form").toHaveCount(0);
        await panel.locator("section").filter({ has: page.getByRole("heading", { name: "Session incidents" }) }).locator("ul.incident-list button").first().click();
        const form = panel.locator("section.review-card");
        await expect(form).toContainText("A decision on this incident can be made after the attempt ends");
        await expect(form.getByRole("button", { name: "Save the decision" })).toHaveCount(0);
        await expect(form.getByRole("button", { name: "Escalate" })).toHaveCount(0);
      }, "RECORDED-REVIEW-UI");

      await softStep("after the attempt ends the incident is reviewed in the UI", async () => {
        const response = await submitFromRunner(studentPage);
        expect(response.status()).toBe(200);
        await page.reload();
        await expect(page.locator(".app-shell")).toBeVisible();
        await goTo(page, EN.nav.monitoring);
        const panel = await openSession(page, exam.title, student3.full_name);
        await panel.locator("section").filter({ has: page.getByRole("heading", { name: "Session incidents" }) }).locator("ul.incident-list button").first().click();
        const form = panel.locator("section.review-card");
        await form.getByRole("radio", { name: "Reject" }).check();
        await form.getByLabel("Rationale", { exact: true }).fill("E2E: reviewed after the exam from the recording.");
        const [review] = await Promise.all([
          page.waitForResponse((r) => /\/incidents\/[^/]+\/review$/.test(r.url())),
          form.getByRole("button", { name: "Save the decision" }).click(),
        ]);
        expect(review.status(), await bodyText(review)).toBe(200);
      }, "RECORDED-REVIEW-AFTER");
    } finally {
      await studentContext.close();
    }
  });
});
