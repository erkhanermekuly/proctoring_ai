import crypto from "node:crypto";

import type { Browser, Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { ApiClient, adminCredentials, waitFor } from "../helpers/api";
import { newAppContext } from "../helpers/browsers";
import { apiAdvance, apiOpenSession } from "../helpers/exam";
import { record } from "../helpers/findings";
import { ensureMainSession, findIncident } from "../helpers/flows";
import { apiAs, ensureAssigned, ensureExam, ensureReady, ensureUser, examOptions, type ExamKey } from "../helpers/seed";
import { loadWorld, updateWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { EN, bodyText, goTo, uiLogin } from "../helpers/ui";

function resultCard(page: Page, title: string): Locator {
  return page.locator("article.result-item").filter({ has: page.getByRole("heading", { name: title }) });
}

async function withPage<T>(browser: Browser, body: (page: Page) => Promise<T>): Promise<T> {
  const context = await newAppContext(browser);
  try {
    return await body(await context.newPage());
  } finally {
    await context.close();
  }
}

/** One attempt through the API: correct SINGLE_CHOICE answer + an essay, then submit. */
async function apiAttempt(key: ExamKey): Promise<{ examTitle: string; sessionId: string }> {
  const teacher = apiAs(await ensureReady("teacher"));
  const student3 = await ensureUser("student3");
  const exam = await ensureExam(teacher, key, examOptions(key));
  await ensureAssigned(teacher, exam.id, [student3.id]);
  const api = apiAs(loadWorld().users.student3);
  let sessionId = loadWorld().sessions[key];
  if (!sessionId) {
    sessionId = await apiOpenSession(api, exam.id);
    await apiAdvance(api, sessionId, "IN_PROGRESS");
    const detail = await api.must("GET", `/sessions/${sessionId}`);
    for (const question of detail.exam.questions) {
      const value = question.question_type === "SINGLE_CHOICE" ? question.options.find((option: any) => option.text === "4").id : "An essay for the visibility check.";
      await api.must("PATCH", `/sessions/${sessionId}/answers`, { question_id: question.id, value, expected_version: 0, idempotency_key: crypto.randomUUID() });
    }
    const submitted = await api.must("POST", `/sessions/${sessionId}/submit`);
    record("INFO", `VISIBILITY-${key.toUpperCase()}-SUBMIT`, "scores in the submit response", { score_earned: submitted.score_earned, score_possible: submitted.score_possible });
    updateWorld((w) => {
      w.sessions[key] = sessionId!;
    });
  }
  return { examTitle: exam.title, sessionId };
}

async function gradeEssay(sessionId: string, points: number): Promise<void> {
  const teacher = apiAs(loadWorld().users.teacher);
  const grading = await teacher.must("GET", `/sessions/${sessionId}/grading`);
  for (const item of grading.items.filter((entry: any) => entry.requires_manual_grading)) {
    await teacher.must("PATCH", `/sessions/${sessionId}/answers/${item.question_id}/grade`, { awarded_points: points, comment: "E2E grade" });
  }
}

test.describe("10 — student results (visibility rules) and appeals (student → committee with MFA)", () => {
  test("My results: HIDDEN / AFTER_GRADING / IMMEDIATE before and after grading", async ({ page }) => {
    const hidden = await apiAttempt("hidden");
    const after = await apiAttempt("aftergrading");
    const immediate = await apiAttempt("immediate");
    const student3 = loadWorld().users.student3;
    await uiLogin(page, student3.email, student3.password, { totpSecret: student3.totpSecret });
    await goTo(page, EN.nav.results);

    await softStep("before grading: hidden / awaiting grading / preliminary score", async () => {
      await expect(resultCard(page, hidden.examTitle)).toContainText("Your teacher does not publish scores for this exam.");
      await expect(resultCard(page, hidden.examTitle).locator(".result-score")).toHaveCount(0);
      await expect(resultCard(page, after.examTitle)).toContainText("The result will appear after your teacher has reviewed the answers.");
      await expect(resultCard(page, after.examTitle).locator(".result-score")).toHaveCount(0);
      await expect(resultCard(page, immediate.examTitle)).toContainText("Preliminary result: some answers are still being reviewed.");
      await expect(resultCard(page, immediate.examTitle).locator(".result-score")).toHaveText("1 of 3");
      const api = apiAs(student3);
      const results = await api.must("GET", "/me/results");
      const bySession = Object.fromEntries(results.map((item: any) => [item.session_id, item]));
      expect.soft(bySession[hidden.sessionId].score_earned, "server hides the HIDDEN score").toBeNull();
      expect.soft(bySession[after.sessionId].score_earned, "server hides the score until grading").toBeNull();
      expect.soft(bySession[immediate.sessionId].score_earned).toBe(1);
      const detail = await api.must("GET", `/sessions/${after.sessionId}`);
      expect.soft(detail.score_earned, "GET /sessions/{id} follows the same rule").toBeNull();
    }, "UI-RESULTS-BEFORE-GRADING");

    await softStep("after grading: final scores for AFTER_GRADING and IMMEDIATE, HIDDEN stays hidden", async () => {
      for (const attempt of [hidden, after, immediate]) await gradeEssay(attempt.sessionId, 2);
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible();
      await goTo(page, EN.nav.results);
      await expect(resultCard(page, hidden.examTitle)).toContainText("Your teacher does not publish scores for this exam.");
      await expect(resultCard(page, hidden.examTitle).locator(".result-score")).toHaveCount(0);
      await expect(resultCard(page, after.examTitle)).toContainText("Final result.");
      await expect(resultCard(page, after.examTitle).locator(".result-score")).toHaveText("3 of 3");
      await expect(resultCard(page, immediate.examTitle)).toContainText("Final result.");
      await expect(resultCard(page, immediate.examTitle).locator(".result-score")).toHaveText("3 of 3");
      const results = await apiAs(student3).must("GET", "/me/results");
      expect.soft(results.find((item: any) => item.session_id === hidden.sessionId)?.score_earned, "HIDDEN never shows the score").toBeNull();
    }, "UI-RESULTS-AFTER-GRADING");
  });

  test("appeal: the student appeals a confirmed incident in My results; the committee (MFA) grants it", async ({ page, browser }) => {
    const sessionId = await ensureMainSession();
    const world = loadWorld();
    const student = world.users.student;
    const exam = world.exams.idcheck;
    let incidentId = String(world.notes.confirmedIncidentId ?? "");
    if (!incidentId) {
      const proctorApi = apiAs(await ensureUser("proctor"));
      const incidents = await proctorApi.must("GET", `/incidents?session_id=${sessionId}&status=NEEDS_REVIEW`);
      const target = incidents.find((incident: any) => incident.kind !== "TECHNICAL");
      await proctorApi.must("POST", `/incidents/${target.id}/review`, { decision: "CONFIRMED", rationale: "E2E fallback confirmation of the incident.", idempotency_key: crypto.randomUUID() });
      incidentId = target.id;
      record("INFO", "FALLBACK-CONFIRMED-INCIDENT", "incident confirmed through the API (08 did not)");
    }
    const rationale = "I pressed Ctrl+C by accident while selecting my own essay text; I did not copy anything from outside.";

    await softStep("student: My results → Exam episodes → Submit an appeal", async () => {
      await uiLogin(page, student.email, student.password);
      await goTo(page, EN.nav.results);
      const cardLocator = resultCard(page, exam.title);
      const episodes = cardLocator.locator("section.student-appeals");
      await expect(episodes.getByRole("heading", { name: "Exam episodes" })).toBeVisible();
      await expect.soft(episodes, "no AI metrics shown to the student").not.toContainText(/confidence|risk/i);
      await episodes.getByRole("button", { name: "Submit an appeal" }).first().click();
      await episodes.getByLabel("Explain why you disagree", { exact: true }).fill(rationale);
      const [response] = await Promise.all([
        page.waitForResponse((r) => /\/incidents\/[^/]+\/appeal$/.test(r.url()) && r.request().method() === "POST"),
        episodes.getByRole("button", { name: "Send appeal" }).click(),
      ]);
      // The API answers with the updated incident (status APPEALED, appeal_id).
      expect([200, 201], await bodyText(response)).toContain(response.status());
      const appealed = await response.json();
      expect(appealed.status).toBe("APPEALED");
      expect(appealed.appeal_status).toBe("OPEN");
      await expect(episodes).toContainText(`Your appeal: ${rationale}`);
      await expect(episodes).toContainText("Appeal under review");
      updateWorld((w) => {
        w.notes.appealId = appealed.appeal_id;
      });
    }, "UI-STUDENT-APPEAL");

    await softStep("committee (MFA sign-in): queue → detail with events, evidence and history → grant the appeal", async () => {
      const committee = await ensureReady("committee");
      await withPage(browser, async (other) => {
        const result = await uiLogin(other, committee.email, committee.password, { totpSecret: loadWorld().users.committee.totpSecret });
        expect(result.mfa, "committee signs in with the second factor").toBe(true);
        await goTo(other, EN.nav.appeals);
        const queue = other.locator("section").filter({ has: other.getByRole("heading", { name: "Appeal queue" }) });
        await queue.getByRole("button", { name: new RegExp(student.full_name) }).first().click();
        const detail = other.locator("section.appeal-detail");
        await expect(detail.getByRole("heading", { name: `Appeal: ${student.full_name}` })).toBeVisible();
        await expect(detail).toContainText(rationale);
        await expect(detail.getByRole("heading", { name: "Decision history" })).toBeVisible();
        await expect(detail).toContainText("Confirmed");
        const decision = detail.locator("form");
        await expect(decision.getByRole("button", { name: "Save decision" }), "nothing is preselected").toBeDisabled();
        await decision.getByRole("radio", { name: "Grant the appeal (cancel the confirmation)" }).check();
        await decision.getByLabel("Decision rationale", { exact: true }).fill("E2E: an accidental key press inside the student's own answer is not a violation.");
        const [response] = await Promise.all([
          other.waitForResponse((r) => /\/appeals\/[^/]+\/resolve$/.test(r.url())),
          decision.getByRole("button", { name: "Save decision" }).click(),
        ]);
        expect(response.status(), await bodyText(response)).toBe(200);
        await expect(detail).toContainText("Decision overturned");
      });
      const incident = await findIncident(apiAs(loadWorld().users.proctor), sessionId, incidentId);
      expect(incident.status).toBe("RESOLVED");
    }, "UI-COMMITTEE-RESOLVE");

    await softStep("student sees the committee decision with its rationale", async () => {
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible();
      await goTo(page, EN.nav.results);
      const episodes = resultCard(page, exam.title).locator("section.student-appeals");
      await expect(episodes).toContainText("Committee decision: Decision overturned");
      await expect(episodes).toContainText("an accidental key press");
    }, "UI-STUDENT-APPEAL-DECISION");
  });

  test("separation of duties: the committee member who confirmed an escalated incident cannot decide its appeal", async ({ page, browser }) => {
    const world = loadWorld();
    const manualId = String(world.notes.manualIncidentId ?? "");
    test.skip(!manualId, "no escalated manual incident from 08");
    const committee = await ensureReady("committee");
    const student2 = world.users.student2;
    const creds = () => loadWorld().users.committee;

    await softStep("committee: Session review → filter “Escalated” → the attempt → confirm the violation with a comment", async () => {
      await uiLogin(page, committee.email, committee.password, { totpSecret: creds().totpSecret });
      await goTo(page, EN.nav.review);
      const buckets = page.getByRole("group", { name: "Review state" });
      await buckets.getByRole("button", { name: "Escalated", exact: true }).click();
      await expect(buckets.getByRole("button", { name: "Escalated", exact: true })).toHaveAttribute("aria-pressed", "true");
      const liveTitle = world.exams.live?.title;
      let row = page.locator("ul.queue-list button.queue-row").filter({ hasText: student2.full_name });
      if (liveTitle) row = row.filter({ hasText: liveTitle });
      await expect(row.first()).toBeVisible({ timeout: 20_000 });
      await expect.soft(row.first(), "the row counts the escalation").toContainText(/\d+ escalated/);
      await row.first().click();
      await expect(page.locator(".review-header h1")).toHaveText(student2.full_name, { timeout: 20_000 });
      const item = page.locator("section.event-list-card").getByRole("button", { name: /Second person entered the room/ }).first();
      await item.click();
      await expect(item).toHaveAttribute("aria-pressed", "true");
      const card = page.locator("section.incident-card");
      await expect(card.getByRole("heading", { level: 2 })).toHaveText(/Second person entered the room/);
      await expect.soft(card).toContainText("Escalated: To the exam committee.");
      const comment = card.getByLabel("Proctor's comment", { exact: true });
      // Fewer than 10 characters: no request, a hint next to the field.
      await comment.fill("short");
      await card.getByRole("button", { name: "Confirm the violation" }).click();
      await expect.soft(comment, "a comment under 10 characters is refused").toHaveAttribute("aria-invalid", "true");
      await comment.fill("E2E: the recording shows another person helping.");
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/incidents/${manualId}/review`)),
        card.getByRole("button", { name: "Confirm the violation" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      await expect.soft(card.getByText("Decision saved: violation confirmed.")).toBeVisible();
      expect((await findIncident(apiAs(loadWorld().users.proctor), world.sessions.live, manualId)).status).toBe("CONFIRMED");
    }, "UI-COMMITTEE-CONFIRM-ESCALATED");

    await softStep("student2 appeals the confirmed incident (terminated attempt)", async () => {
      const api = apiAs(student2);
      const incidents = await api.must("GET", `/me/sessions/${world.sessions.live}/incidents`);
      expect(incidents.map((incident: any) => incident.id)).toContain(manualId);
      const appeal = await api.req("POST", `/incidents/${manualId}/appeal`, { rationale: "Nobody else was in the room; it was a reflection in the window." });
      expect([200, 201], appeal.text).toContain(appeal.status);
      expect(appeal.json.status).toBe("APPEALED");
      const again = await api.req("POST", `/incidents/${manualId}/appeal`, { rationale: "A second appeal for the same incident." });
      expect(again.status, "one appeal per incident").toBe(409);
      if (again.json?.detail?.code !== "APPEAL_EXISTS") {
        record("BUG", "APPEAL-REPEAT-CODE", "A second appeal for the same incident is refused with 409 INCIDENT_NOT_APPEALABLE instead of the contract's 409 APPEAL_EXISTS", {
          repro: `POST /api/v1/incidents/${manualId}/appeal twice as student2 (spec 10, step "student2 appeals…")`,
          response: again.text,
          rootCause: "apps/api/app/appeals_api.py appeal_incident: the status check (≠ CONFIRMED → INCIDENT_NOT_APPEALABLE) runs before the one-appeal-per-incident check; APPEAL_EXISTS is only raised on the IntegrityError race",
        });
      }
      expect.soft(again.json?.detail?.code, "contract: 409 APPEAL_EXISTS").toBe("APPEAL_EXISTS");
    }, "API-STUDENT2-APPEAL");

    await softStep("the confirming committee member gets SEPARATION_OF_DUTIES in the UI", async () => {
      await goTo(page, EN.nav.appeals);
      const queue = page.locator("section").filter({ has: page.getByRole("heading", { name: "Appeal queue" }) });
      await queue.getByRole("button", { name: new RegExp(student2.full_name) }).first().click();
      const detail = page.locator("section.appeal-detail");
      const decision = detail.locator("form");
      await decision.getByRole("radio", { name: "Dismiss the appeal (uphold the decision)" }).check();
      await decision.getByLabel("Decision rationale", { exact: true }).fill("E2E: I confirmed this incident myself.");
      const [response] = await Promise.all([
        page.waitForResponse((r) => /\/appeals\/[^/]+\/resolve$/.test(r.url())),
        decision.getByRole("button", { name: "Save decision" }).click(),
      ]);
      expect(response.status()).toBe(409);
      expect((await response.json()).detail?.code).toBe("SEPARATION_OF_DUTIES");
      await expect(detail.getByText("Another staff member must resolve this appeal: you confirmed the incident.")).toBeVisible();
    }, "UI-SEPARATION-OF-DUTIES");

    await softStep("another authorised person (administrator) resolves it: UPHELD", async () => {
      await withPage(browser, async (other) => {
        const admin = adminCredentials();
        await uiLogin(other, admin.email, admin.password, { totpSecret: admin.totpSecret });
        await goTo(other, EN.nav.appeals);
        const queue = other.locator("section").filter({ has: other.getByRole("heading", { name: "Appeal queue" }) });
        await queue.getByRole("button", { name: new RegExp(student2.full_name) }).first().click();
        const decision = other.locator("section.appeal-detail form");
        await decision.getByRole("radio", { name: "Dismiss the appeal (uphold the decision)" }).check();
        await decision.getByLabel("Decision rationale", { exact: true }).fill("E2E: the recording is conclusive; the confirmation stands.");
        const [response] = await Promise.all([
          other.waitForResponse((r) => /\/appeals\/[^/]+\/resolve$/.test(r.url())),
          decision.getByRole("button", { name: "Save decision" }).click(),
        ]);
        expect(response.status(), await bodyText(response)).toBe(200);
      });
      const appeals = await ApiClient.admin().must("GET", `/appeals?status=UPHELD`);
      expect(appeals.some((appeal: any) => appeal.incident_id === manualId)).toBe(true);
    }, "UI-ADMIN-RESOLVE");
    void waitFor;
  });
});
