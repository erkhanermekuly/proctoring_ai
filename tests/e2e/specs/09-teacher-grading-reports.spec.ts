import fs from "node:fs";

import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { ApiClient, adminCredentials } from "../helpers/api";
import { newAppContext } from "../helpers/browsers";
import { answerCurrent, card, openQuestionOfType, submitFromRunner, waitSaved } from "../helpers/exam";
import { ensureMainSession } from "../helpers/flows";
import { record } from "../helpers/findings";
import { AUTO_POINTS, apiAs, ensureReady, ensureUser } from "../helpers/seed";
import { loadWorld, updateWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { EN, bodyText, goTo, uiLogin } from "../helpers/ui";

async function teacherLogin(page: Page): Promise<void> {
  const teacher = await ensureReady("teacher");
  await uiLogin(page, teacher.email, teacher.password);
}

function currentItem(page: Page): Locator {
  return page.locator("article.grading-item");
}

/**
 * Picks an exam in the "Exam" filter of Analytics (options read "<title> · <status>"); waits for
 * the exam list to load first.
 */
async function chooseExam(select: Locator, title: string): Promise<void> {
  const option = select.locator("option").filter({ hasText: title }).first();
  await expect(option).toBeAttached({ timeout: 20_000 });
  const label = (await select.locator("option").allInnerTexts()).find((text) => text.startsWith(title));
  await select.selectOption({ label: label ?? title });
}

/** Parses a CSV line with quoted fields. */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      out.push(field);
      field = "";
    } else field += char;
  }
  out.push(field);
  return out;
}

test.describe("09 — teacher: manual grading, grade override, reports, CSV", () => {
  test("grading queue → grade the open answers with comments → override an automatic grade", async ({ page }) => {
    const sessionId = await ensureMainSession();
    const world = loadWorld();
    const student = world.users.student;
    const exam = world.exams.idcheck;
    const teacherApi = apiAs(world.users.teacher);
    // The "Grading" section is the administrator's: a teacher's exams have test questions only.
    const admin = adminCredentials();
    await uiLogin(page, admin.email, admin.password, { totpSecret: admin.totpSecret });
    await goTo(page, EN.nav.grading);

    await softStep("queue: the main attempt with 3 ungraded answers", async () => {
      await page.getByLabel("Exam", { exact: true }).selectOption({ label: exam.title });
      const row = page.locator("table tbody tr").filter({ hasText: student.full_name });
      await expect(row).toContainText("Ungraded answers: 3");
      await row.getByRole("button", { name: `Open work: ${student.full_name}, ${exam.title}` }).click();
      await expect(page.locator(".session-grading h2")).toHaveText(student.full_name);
    }, "UI-GRADING-QUEUE");

    const grades: Record<string, { points: string; comment: string }> = {
      SHORT_TEXT: { points: "1", comment: "Correct: Astana." },
      ESSAY: { points: "1,5", comment: "Good structure; examples are missing." },
      IMAGE_FILE: { points: "0,5", comment: "The photo is readable but incomplete." },
    };
    await softStep("grade SHORT_TEXT, ESSAY, IMAGE_FILE in the UI (comma decimals, comments); the file answer is shown", async () => {
      for (let round = 0; round < 3; round += 1) {
        const item = currentItem(page);
        await expect(item.locator(".grading-item-header .badge.warning"), "the current item awaits a grade").toBeVisible();
        const typeLabel = (await item.locator(".grading-item-header .muted").innerText()).split("·")[0].trim();
        const type = typeLabel === "Short answer" ? "SHORT_TEXT" : typeLabel === "Essay" ? "ESSAY" : typeLabel === "File" ? "IMAGE_FILE" : typeLabel;
        const grade = grades[type];
        expect(grade, `pending item type ${typeLabel}`).toBeTruthy();
        if (type === "IMAGE_FILE") {
          const image = item.getByRole("img", { name: "Answer file: empty.png" });
          await expect(image).toBeVisible();
          expect(await image.getAttribute("src")).toMatch(/^\/api\/v1\/media\//);
          await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth), { message: "answer file rendered" }).toBeGreaterThan(0);
        }
        await item.getByLabel(/^Points \(of /).fill(grade.points);
        await item.getByLabel("Grader's comment (optional)", { exact: true }).fill(grade.comment);
        const [response] = await Promise.all([
          page.waitForResponse((r) => /\/answers\/[^/]+\/grade$/.test(r.url()) && r.request().method() === "PATCH"),
          item.getByRole("button", { name: "Save grade" }).click(),
        ]);
        expect(response.status(), await bodyText(response)).toBe(200);
        const body = await response.json();
        expect.soft(body.comment).toBe(grade.comment);
      }
      const grading = await teacherApi.must("GET", `/sessions/${sessionId}/grading`);
      expect(grading.session.grading_status).toBe("GRADED");
      expect(grading.session.score_earned).toBeCloseTo(AUTO_POINTS + 3, 5);
      await expect(page.locator(".grading-summary")).toContainText("of 11");
    }, "UI-GRADING-MANUAL");

    await softStep("override an automatic grade (NUMERIC) with a reason → 200, audited", async () => {
      const navigator = page.getByRole("navigation", { name: "Questions of the attempt" });
      const grading = await teacherApi.must("GET", `/sessions/${sessionId}/grading`);
      const numeric = grading.items.find((item: any) => item.question_type === "NUMERIC");
      await navigator.getByRole("button", { name: new RegExp(`^Question ${numeric.number}:`) }).click();
      const item = currentItem(page);
      await expect(item.getByRole("heading", { name: `Question ${numeric.number} of 10` })).toBeVisible();
      await item.getByRole("button", { name: "Change the automatic grade" }).click();
      await item.getByLabel(/^Points \(of /).fill("0");
      await item.getByRole("button", { name: "Change grade" }).click();
      await expect(item.getByText("Give a reason for changing the automatic grade.")).toBeVisible();
      await item.getByLabel("Reason for changing the grade", { exact: true }).fill("E2E: the unit was required by the task.");
      const [response] = await Promise.all([
        page.waitForResponse((r) => /\/answers\/[^/]+\/grade$/.test(r.url())),
        item.getByRole("button", { name: "Change grade" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      await expect(item.getByText("Grade changed manually")).toBeVisible();
      const after = await teacherApi.must("GET", `/sessions/${sessionId}/grading`);
      expect(after.session.score_earned).toBeCloseTo(AUTO_POINTS + 3 - 1, 5);
      const audit = await (await import("../helpers/api")).ApiClient.admin().must("GET", `/admin/audit-logs?action=answer.grade_overridden&limit=5`);
      expect.soft(audit.length).toBeGreaterThan(0);
      // Put the automatic result back so the score shown to the student is the natural one.
      await teacherApi.must("PATCH", `/sessions/${sessionId}/answers/${numeric.question_id}/grade`, { awarded_points: 1, comment: "E2E: restored" });
    }, "UI-GRADING-OVERRIDE");
  });

  test("reports: exam statistics, attempts, session report (identity, termination), CSV, reopen attempt", async ({ page, browser }) => {
    const sessionId = await ensureMainSession();
    const world = loadWorld();
    const exam = world.exams.idcheck;
    await teacherLogin(page);
    // "Analytics" (formerly "Reports"): the period overview on top, the chosen exam's statistics,
    // attempts, session report and CSV export below. The first "Exam" select is the page filter.
    await goTo(page, EN.nav.reports);
    const select = page.getByLabel("Exam", { exact: true }).first();

    await softStep("exam statistics and question quality", async () => {
      await chooseExam(select, exam.title);
      const stats = page.locator("section.content-card").filter({ has: page.getByRole("heading", { name: "Exam statistics" }) });
      await expect(stats).toBeVisible();
      await expect(stats).toContainText("Question quality");
      const rows = stats.locator("table tbody tr");
      await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(10);
    }, "UI-REPORT-STATS");

    await softStep("student attempts → open the session report: identity status and score", async () => {
      const attempts = page.locator("section.content-card").filter({ has: page.getByRole("heading", { name: "Student attempts" }) });
      await attempts.getByRole("button", { name: `Open report: ${world.users.student.full_name}` }).click();
      const report = page.locator("section.content-card").filter({ has: page.locator("dl.report-summary") });
      await expect(report).toContainText(world.users.student.full_name);
      await expect(report).toContainText("Identity check");
      // HYB-05: the report names who confirmed the identity, the server or a person.
      await expect.soft(report).toContainText(/confirmed by/);
      await expect(report).toContainText(/\d+(\.\d+)? \/ 11/);
    }, "UI-REPORT-SESSION");

    await softStep("terminated live session: the report shows the termination reason", async () => {
      const liveSession = world.sessions.live;
      test.skip(!liveSession, "no live session");
      const liveExam = world.exams.live;
      await chooseExam(select, liveExam.title);
      const attempts = page.locator("section.content-card").filter({ has: page.getByRole("heading", { name: "Student attempts" }) });
      await attempts.getByRole("button", { name: `Open report: ${world.users.student2.full_name}` }).click();
      const report = page.locator("section.content-card").filter({ has: page.locator("dl.report-summary") });
      await expect(report).toContainText("Terminated early");
      await expect(report).toContainText("a second person helped the student");
    }, "UI-REPORT-TERMINATION");

    await softStep("CSV export: UTF-8, every attempt, trailing identity_status and termination_reason columns", async () => {
      await chooseExam(select, exam.title);
      const exportCard = page.locator("section.content-card").filter({ has: page.getByRole("heading", { name: "Per-exam export" }) });
      const [download] = await Promise.all([page.waitForEvent("download"), exportCard.getByRole("button", { name: "Download CSV" }).click()]);
      const text = fs.readFileSync((await download.path())!, "utf8").replace(/^﻿/, "");
      const lines = text.trim().split(/\r?\n/);
      const header = parseCsvLine(lines[0]);
      record("INFO", "CSV-HEADER", header.join(","));
      expect(header.slice(0, 8)).toEqual(["session_id", "student_id", "status", "score_earned", "score_possible", "risk_score", "incidents", "evidence_count"]);
      expect(header.slice(-2)).toEqual(["identity_status", "termination_reason"]);
      const row = lines.slice(1).map(parseCsvLine).find((fields) => fields[0] === sessionId);
      expect(row, "main session row").toBeTruthy();
      const byName = Object.fromEntries(header.map((name, index) => [name, row![index]]));
      expect.soft(byName.student_email).toBe(world.users.student.email);
      expect.soft(byName.identity_status).toBe("VERIFIED");
      expect.soft(byName.grading_status).toBe("GRADED");
      expect.soft(byName.termination_reason).toBe("");
    }, "UI-REPORT-CSV");

    await softStep("“Reopen attempt”: reason + minutes → the student continues the same attempt → resubmit → regraded (audit session.reopened)", async () => {
      const edge = world.exams.edgeDeadline;
      const edgeSession = world.sessions.edgeDeadline;
      expect(edge && edgeSession, "one-minute exam session from 07").toBeTruthy();
      await chooseExam(select, edge.title);
      const attempts = page.locator("section.content-card").filter({ has: page.getByRole("heading", { name: "Student attempts" }) });
      await attempts.getByRole("button", { name: `Open report: ${world.users.student2.full_name}` }).click();
      const report = page.locator("section.content-card").filter({ has: page.locator("dl.report-summary") });
      await expect(report).toContainText(world.users.student2.full_name);
      const student2 = apiAs(world.users.student2);
      const before = await student2.must("GET", `/sessions/${edgeSession}`);
      await report.getByRole("button", { name: "Reopen attempt" }).click();
      await report.getByLabel("Reason (at least 10 characters)", { exact: true }).fill("short");
      await expect(report.getByRole("button", { name: "Reopen", exact: true }), "reason under 10 characters").toBeDisabled();
      await report.getByLabel("Reason (at least 10 characters)", { exact: true }).fill("E2E: a confirmed technical failure on the student's computer.");
      await report.getByLabel("Time to continue, minutes", { exact: true }).fill("5");
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/sessions/${edgeSession}/reopen`)),
        report.getByRole("button", { name: "Reopen", exact: true }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      await expect(page.getByText("The attempt was reopened: the student can continue until the new deadline.")).toBeVisible();
      const reopened = await student2.must("GET", `/sessions/${edgeSession}`);
      expect(reopened.status).toBe("IN_PROGRESS");
      expect(reopened.attempt_number, "the same attempt continues").toBe(before.attempt_number);
      const audit = await ApiClient.admin().must("GET", `/admin/audit-logs?action=session.reopened&object_id=${edgeSession}&limit=5`);
      expect(audit.length).toBeGreaterThan(0);
      expect(audit[0].old_values?.status).toBe("COMPLETED");
      expect(String(audit[0].new_values?.reason ?? "")).toContain("technical failure");
      updateWorld((w) => {
        w.notes.reopenedSession = edgeSession;
      });
    }, "UI-REPORT-REOPEN");

    await softStep("the student resumes the reopened attempt in the UI, changes an answer and submits; the attempt is graded again", async () => {
      const edge = world.exams.edgeDeadline;
      const edgeSession = String(loadWorld().notes.reopenedSession ?? "");
      expect(edgeSession).not.toBe("");
      const context = await newAppContext(browser);
      try {
        const other = await context.newPage();
        const user = loadWorld().users.student2;
        await uiLogin(other, user.email, user.password);
        await goTo(other, EN.nav.exam);
        await other.getByRole("button", { name: `Resume: ${edge.title}` }).click();
        await expect(other.locator(".exam-runner")).toBeVisible({ timeout: 30_000 });
        await openQuestionOfType(other, "SHORT_TEXT");
        await expect(card(other).getByRole("textbox"), "the earlier answer is kept").toHaveValue("answered just before the deadline");
        await answerCurrent(other, "SHORT_TEXT", "answer changed after the reopening");
        await waitSaved(other);
        const submitted = await submitFromRunner(other);
        expect(submitted.status()).toBe(200);
      } finally {
        await context.close();
      }
      const final = await apiAs(loadWorld().users.student2).must("GET", `/sessions/${edgeSession}`);
      expect(final.status).toBe("COMPLETED");
      expect(final.answers.find((answer: any) => answer.question_id === loadWorld().questions.SHORT_TEXT.id)?.value).toBe("answer changed after the reopening");
      const grading = await apiAs(loadWorld().users.teacher).must("GET", `/sessions/${edgeSession}/grading`);
      expect(grading.session.grading_status, "manual answers need grading again").toBe("PENDING_MANUAL");
    }, "UI-REOPEN-RESUBMIT");

    await softStep("reopening needs exams.manage: PROCTOR staff and proctors get 403", async () => {
      const mainSession = world.sessions.main;
      for (const key of ["teacher2", "proctor"] as const) {
        const response = await apiAs(await ensureUser(key)).post(`/sessions/${mainSession}/reopen`, { reason: "E2E: must not be allowed to reopen", minutes: 5 });
        expect.soft(response.status, `${key} → reopen`).toBe(403);
      }
      const main = await apiAs(loadWorld().users.student).must("GET", `/sessions/${mainSession}`);
      expect(main.status, "the main attempt stays finished").toBe("COMPLETED");
    }, "API-REOPEN-FORBIDDEN");

    await softStep("biometrics are separated from results: the teacher cannot list identity photos", async () => {
      const response = await apiAs(world.users.teacher).get(`/sessions/${sessionId}/identity-checks`);
      expect(response.status).toBe(403);
    });
  });

  test("committee (oversight): exams are read-only, assignments visible without changes, reports available", async ({ page }) => {
    const world = loadWorld();
    const exam = world.exams.idcheck;
    const committee = await ensureReady("committee");
    await uiLogin(page, committee.email, committee.password, { totpSecret: loadWorld().users.committee.totpSecret });

    await softStep("Exam management: no “New exam”, the exam is “view only” without management actions", async () => {
      await goTo(page, EN.nav.exams);
      await expect(page.getByRole("button", { name: "New exam" })).toHaveCount(0);
      const row = page.locator("table tbody tr").filter({ hasText: exam.title });
      await expect(row).toContainText("view only");
      await row.getByRole("button", { name: `Open exam “${exam.title}”` }).click();
      const ws = page.locator("section.exam-workspace");
      await expect(ws.locator(".workspace-title")).toContainText("view only");
      await expect(ws.getByRole("button", { name: "Publish" })).toHaveCount(0);
      await expect(ws.getByRole("button", { name: "Archive" })).toHaveCount(0);
      await expect(ws.getByRole("button", { name: "Save draft" })).toHaveCount(0);
      await ws.getByRole("tab", { name: "Assignments" }).click();
      await expect(ws.getByText(/^View only: the exam owner, exam teachers and administrators/)).toBeVisible();
      await expect(ws.locator("table tbody tr").filter({ hasText: loadWorld().users.student.full_name })).toBeVisible();
      await expect(ws.getByRole("button", { name: /^Edit accommodations: / })).toHaveCount(0);
      await expect(ws.getByRole("button", { name: /^Revoke assignment: / })).toHaveCount(0);
      await expect(ws.getByRole("button", { name: /^Assign \(students/ })).toHaveCount(0);
      await ws.getByRole("tab", { name: "Staff" }).click();
      await expect(ws.getByRole("button", { name: /^Add staff/ })).toHaveCount(0);
      await expect(ws.getByRole("button", { name: /^Remove from exam: / })).toHaveCount(0);
    }, "UI-COMMITTEE-EXAMS-READONLY");

    await softStep("API: can_manage=false, changes → 403 EXAM_MANAGE_FORBIDDEN, assignments readable", async () => {
      const api = apiAs(loadWorld().users.committee);
      const exams = await api.must("GET", "/exams");
      expect(exams.find((item: any) => item.id === exam.id)?.can_manage).toBe(false);
      const patch = await api.patch(`/exams/${exam.id}`, { title: "changed by the committee" });
      expect(patch.status).toBe(403);
      // No exams.manage at all → the generic permission check answers first ({"detail": "Forbidden"}).
      record("INFO", "COMMITTEE-PATCH-403", `committee PATCH /exams/{id} → ${patch.status} ${patch.text.slice(0, 120)}`);
      const assign = await api.post(`/exams/${exam.id}/assignments`, { student_ids: [loadWorld().users.student3.id] });
      expect(assign.status).toBe(403);
      const list = await api.get(`/exams/${exam.id}/assignments`);
      expect(list.status, "oversight reads assignments").toBe(200);
      const reopen = await api.post(`/sessions/${world.sessions.main}/reopen`, { reason: "E2E: the committee must not reopen", minutes: 5 });
      expect(reopen.status).toBe(403);
    }, "API-COMMITTEE-READONLY");

    await softStep("Reports: statistics and the session report are available, without “Reopen attempt”", async () => {
      await goTo(page, EN.nav.reports);
      const select = page.getByLabel("Exam", { exact: true }).first();
      await chooseExam(select, exam.title);
      await expect(page.locator("section.content-card").filter({ has: page.getByRole("heading", { name: "Exam statistics" }) })).toBeVisible();
      const attempts = page.locator("section.content-card").filter({ has: page.getByRole("heading", { name: "Student attempts" }) });
      await attempts.getByRole("button", { name: `Open report: ${loadWorld().users.student.full_name}` }).click();
      const report = page.locator("section.content-card").filter({ has: page.locator("dl.report-summary") });
      await expect(report).toContainText(loadWorld().users.student.full_name);
      await expect(report.getByRole("button", { name: "Reopen attempt" })).toHaveCount(0);
    }, "UI-COMMITTEE-REPORTS");
  });
});
