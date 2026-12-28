import fs from "node:fs";
import path from "node:path";

import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { adminCredentials } from "../helpers/api";
import { newAppContext } from "../helpers/browsers";
import { IMAGES_DIR } from "../helpers/env";
import { record } from "../helpers/findings";
import { apiAs, ensureReady, ensureUser, examOptions, questionDefs, type QuestionDef } from "../helpers/seed";
import { loadWorld, updateWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { EN, bodyText, goTo, navLabels, uiLogin } from "../helpers/ui";

const ATTACHMENT = path.join(IMAGES_DIR, "face.jpg");

async function teacherLogin(page: Page): Promise<void> {
  const teacher = await ensureReady("teacher");
  await uiLogin(page, teacher.email, teacher.password);
}

/** The "Question bank" section is the administrator's: a teacher writes questions in the exam itself. */
async function adminLogin(page: Page): Promise<void> {
  const admin = adminCredentials();
  await uiLogin(page, admin.email, admin.password, { totpSecret: admin.totpSecret });
}

function editor(page: Page): Locator {
  return page.locator("section.question-editor");
}

async function selectBank(page: Page, name: string): Promise<void> {
  await page.locator("section.bank-list").getByRole("button", { name: new RegExp(name) }).click();
  await expect(page.locator("section.bank-header")).toContainText(name);
}

async function createBankUi(page: Page, name: string): Promise<string> {
  await page.getByLabel("New bank name", { exact: true }).fill(name);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/v1/question-banks") && r.request().method() === "POST"),
    page.getByRole("button", { name: "Create bank" }).click(),
  ]);
  expect(response.status(), await bodyText(response)).toBe(201);
  const bank = await response.json();
  await selectBank(page, name);
  return bank.id;
}

/** Fills the question editor for one of the canonical questions and saves it. */
async function createQuestionUi(page: Page, def: QuestionDef): Promise<any> {
  await page.getByRole("button", { name: "New question" }).click();
  const e = editor(page);
  await expect(e.getByRole("heading", { name: "New question" })).toBeVisible();
  await e.getByLabel("Question type", { exact: true }).selectOption(def.type);
  await e.getByLabel("Points", { exact: true }).fill(String(def.points));
  await e.getByLabel("Question text", { exact: true }).fill(def.prompt);
  await e.getByLabel("Tags", { exact: true }).fill("e2e, ui");
  const options = def.options ?? [];
  switch (def.type) {
    case "SINGLE_CHOICE":
    case "MULTIPLE_CHOICE": {
      for (let index = 2; index < options.length; index += 1) await e.getByRole("button", { name: "Add option" }).click();
      for (let index = 0; index < options.length; index += 1) await e.getByLabel(`Text of option ${index + 1}`, { exact: true }).fill(options[index]);
      const correct = Array.isArray(def.correct_answer) ? (def.correct_answer as number[]) : [def.correct_answer as number];
      const role = def.type === "SINGLE_CHOICE" ? "radio" : "checkbox";
      for (const index of correct) await e.getByRole(role, { name: `Correct answer: ${options[index]}`, exact: true }).check();
      break;
    }
    case "TRUE_FALSE":
      await e.getByRole("radio", { name: def.correct_answer ? "True" : "False", exact: true }).check();
      break;
    case "NUMERIC":
      await e.getByLabel("Correct value", { exact: true }).fill(String(def.correct_answer));
      await e.getByLabel("Tolerance (±)", { exact: true }).fill(String((def.content as any)?.tolerance ?? 0));
      break;
    case "MATCHING": {
      const targets = ((def.content as any)?.targets ?? []) as string[];
      for (let index = 0; index < options.length; index += 1) await e.getByLabel(`Item ${index + 1}`, { exact: true }).fill(options[index]);
      for (let index = 0; index < targets.length; index += 1) await e.getByLabel(`Match ${index + 1}`, { exact: true }).fill(targets[index]);
      const correct = def.correct_answer as number[];
      for (let index = 0; index < options.length; index += 1) {
        await e.getByLabel(`Match for “${options[index]}”`, { exact: true }).selectOption({ label: targets[correct[index]] });
      }
      break;
    }
    case "ORDERING": {
      // The editor takes the items in the correct order: "1", "2", "3".
      const ordered = (def.correct_answer as number[]).map((position) => options[position]);
      for (let index = 2; index < ordered.length; index += 1) await e.getByRole("button", { name: "Add item" }).click();
      for (let index = 0; index < ordered.length; index += 1) await e.getByLabel(`Item at position ${index + 1}`, { exact: true }).fill(ordered[index]);
      break;
    }
    case "FILL_IN_THE_BLANK":
      await e.getByLabel("Accepted answer 1", { exact: true }).fill(String(def.correct_answer));
      await expect(e.getByRole("checkbox", { name: "Case-sensitive" })).not.toBeChecked();
      break;
    default:
      break;
  }
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/v1/questions") && r.request().method() === "POST"),
    e.getByRole("button", { name: "Create question" }).click(),
  ]);
  expect(response.status(), `${def.type}: ${await bodyText(response)}`).toBe(201);
  await expect(e.getByText("Question saved.")).toBeVisible();
  return response.json();
}

async function closeEditor(page: Page): Promise<void> {
  await editor(page).getByRole("button", { name: "Close the editor" }).click();
  await expect(editor(page)).toHaveCount(0);
}

/**
 * The exam workspace is four step tabs: "Proctoring rules" → "Basics" → "Assignments" →
 * "Publication" (the accessible name also carries the state, e.g. "Basics — done").
 */
async function examStep(page: Page, step: "Basics" | "Proctoring rules" | "Assignments" | "Publication"): Promise<void> {
  const tab = page.locator("section.exam-workspace").getByRole("tablist", { name: "Exam steps" }).getByRole("tab", { name: step });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

/** datetime-local value in the browser's time zone. */
async function localInput(page: Page, at: number): Promise<string> {
  return page.evaluate((ms) => {
    const date = new Date(ms);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }, at);
}

test.describe("04 — teacher: question bank, exam authoring, assignments, staff", () => {
  test("question bank: every question type in the editor, image attachment, duplicate / delete / restore", async ({ page }) => {
    const world = loadWorld();
    const bankName = `E2E UI bank ${world.runId}`;
    const teacher = await ensureReady("teacher");
    // The questions go to the teacher's bank, so that the teacher can take them into the exam.
    const bankId = (await apiAs(teacher).must("POST", "/question-banks", { name: bankName, description: "Filled in the UI by the administrator" })).id as string;
    await adminLogin(page);
    await goTo(page, EN.nav.questions);
    await softStep("create a bank; open the teacher's bank", async () => {
      await createBankUi(page, `E2E Admin bank ${world.runId}`);
      await selectBank(page, bankName);
      updateWorld((w) => {
        w.uiBankId = bankId;
      });
    }, "UI-BANK-CREATE");

    const created: Record<string, any> = {};
    for (const def of questionDefs(world.runId)) {
      await softStep(`create ${def.type} in the editor`, async () => {
        const question = await createQuestionUi(page, def);
        created[def.type] = question;
        const expected = def.correct_answer ?? null;
        if (def.type === "ORDERING") {
          // Stored order is shuffled by the editor; the correct order must still be "1","2","3".
          const texts = (question.correct_answer_json as number[]).map((position: number) => question.options.find((option: any) => option.position === position)?.text);
          expect(texts, "ORDERING correct order").toEqual(["1", "2", "3"]);
        } else {
          expect(question.correct_answer_json, `${def.type} correct_answer`).toEqual(expected);
        }
        if (def.type === "MATCHING") expect(question.content_json?.targets).toEqual(["Astana", "Paris"]);
        if (def.type === "NUMERIC") expect(question.content_json?.tolerance).toBe(0.01);
        if (def.type === "SINGLE_CHOICE") {
          await softStep("attach an image to the question (upload + preview through /api/v1/media)", async () => {
            const e = editor(page);
            const [upload] = await Promise.all([
              page.waitForResponse((r) => /\/questions\/[^/]+\/attachments$/.test(r.url()) && r.request().method() === "POST"),
              e.getByLabel("Add image", { exact: true }).setInputFiles(ATTACHMENT),
            ]);
            expect(upload.status(), await bodyText(upload)).toBe(201);
            await expect(e.getByText("Image “face.jpg” uploaded.")).toBeVisible();
            const image = e.getByRole("img", { name: "Question image: face.jpg" });
            await expect(image).toBeVisible();
            expect(await image.getAttribute("src")).toMatch(/^\/api\/v1\/media\//);
            await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth), { message: "attachment rendered" }).toBeGreaterThan(0);
          }, "UI-QUESTION-ATTACHMENT");
        }
        await closeEditor(page);
      }, `UI-QUESTION-${def.type}`);
    }

    await softStep("the bank lists 10 questions; type filter works", async () => {
      await expect(page.getByText("Showing 10 of 10")).toBeVisible();
      await page.getByLabel("Type", { exact: true }).selectOption("MATCHING");
      await expect(page.locator("table tbody tr")).toHaveCount(1);
      await page.getByLabel("Type", { exact: true }).selectOption("");
      await expect(page.locator("table tbody tr")).toHaveCount(10);
    });

    await softStep("duplicate → edit the copy → delete → show deleted → restore → delete", async () => {
      const essay = questionDefs(world.runId).find((def) => def.type === "ESSAY")!;
      const [dup] = await Promise.all([
        page.waitForResponse((r) => /\/questions\/[^/]+\/duplicate$/.test(r.url())),
        page.getByRole("button", { name: `Duplicate question “${essay.prompt}”` }).click(),
      ]);
      expect(dup.status()).toBe(201);
      const e = editor(page);
      await expect(e.getByRole("heading", { name: "Edit question" })).toBeVisible();
      const copyPrompt = `${essay.prompt} (copy)`;
      await e.getByLabel("Question text", { exact: true }).fill(copyPrompt);
      await Promise.all([
        page.waitForResponse((r) => /\/questions\/[^/]+$/.test(r.url()) && r.request().method() === "PUT" && r.status() === 200),
        e.getByRole("button", { name: "Save changes" }).click(),
      ]);
      await closeEditor(page);
      await page.getByRole("button", { name: `Delete question “${copyPrompt}”` }).click();
      const dialog = page.getByRole("dialog", { name: "Delete the question?" });
      await Promise.all([
        page.waitForResponse((r) => /\/questions\/[^/]+$/.test(r.url()) && r.request().method() === "DELETE" && r.status() === 204),
        dialog.getByRole("button", { name: "Delete", exact: true }).click(),
      ]);
      await expect(page.getByRole("button", { name: `Open question “${copyPrompt}”` })).toHaveCount(0);
      await page.getByRole("checkbox", { name: "Show deleted" }).check();
      const restore = page.getByRole("button", { name: `Restore question “${copyPrompt}”` });
      await expect(restore).toBeVisible();
      await Promise.all([page.waitForResponse((r) => /\/restore$/.test(r.url()) && r.status() === 200), restore.click()]);
      await expect(page.getByRole("button", { name: `Delete question “${copyPrompt}”` })).toBeVisible();
      await page.getByRole("button", { name: `Delete question “${copyPrompt}”` }).click();
      await Promise.all([
        page.waitForResponse((r) => /\/questions\/[^/]+$/.test(r.url()) && r.request().method() === "DELETE" && r.status() === 204),
        page.getByRole("dialog", { name: "Delete the question?" }).getByRole("button", { name: "Delete", exact: true }).click(),
      ]);
      await page.getByRole("checkbox", { name: "Show deleted" }).uncheck();
    }, "UI-QUESTION-DUPLICATE-DELETE-RESTORE");

    if (Object.keys(created).length === 10) {
      updateWorld((w) => {
        w.bankId = bankId;
        w.questions = Object.fromEntries(
          Object.entries(created).map(([type, question]) => [type, { id: question.id, type, prompt: question.prompt, points: Number(question.points) }]),
        );
      });
    } else {
      record("INFO", "UI-BANK-INCOMPLETE", `only ${Object.keys(created).length} of 10 questions were created in the UI; the API bank is used for the exams`);
    }
  });

  test("question bank: export JSON, import into a new bank with a preview of the errors", async ({ page }) => {
    const world = loadWorld();
    await adminLogin(page);
    await goTo(page, EN.nav.questions);
    const source = `E2E UI bank ${world.runId}`;
    let exported: any = null;

    await softStep("export JSON downloads the active questions in the proctoring-questions/v1 format", async () => {
      await selectBank(page, source);
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export JSON" }).click()]);
      exported = JSON.parse(fs.readFileSync((await download.path())!, "utf8"));
      expect(exported.format).toBe("proctoring-questions/v1");
      expect(exported.questions).toHaveLength(10);
      const matching = exported.questions.find((question: any) => question.question_type === "MATCHING");
      expect(matching.correct_answer).toEqual([0, 1]);
      expect(matching.content.targets).toEqual(["Astana", "Paris"]);
    }, "UI-BANK-EXPORT");

    await softStep("import into a new bank: preview (10 valid, 1 invalid) then import", async () => {
      expect(exported).not.toBeNull();
      const payload = {
        ...exported,
        questions: [...exported.questions, { question_type: "SINGLE_CHOICE", prompt: "Broken", options: [{ text: "a" }, { text: "b" }], correct_answer: 7, points: 1 }],
      };
      await createBankUi(page, `E2E Imported ${world.runId}`);
      await page.getByRole("button", { name: "Import", exact: true }).click();
      const [dry] = await Promise.all([
        page.waitForResponse((r) => r.url().includes("/import") && r.url().includes("dry_run=true")),
        page.getByLabel("File to import", { exact: true }).setInputFiles({ name: "bank.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(payload)) }),
      ]);
      expect(dry.status(), await bodyText(dry)).toBe(200);
      await expect(page.getByText("Check: questions to create — 10, with errors — 1.")).toBeVisible();
      await expect(page.getByText("Questions with errors: 1")).toBeVisible();
      const [done] = await Promise.all([
        page.waitForResponse((r) => /\/question-banks\/[^/]+\/import$/.test(new URL(r.url()).pathname) && !r.url().includes("dry_run=true")),
        page.getByRole("button", { name: "Import 10 questions" }).click(),
      ]);
      expect(done.status()).toBe(200);
      await expect(page.getByText("Imported 10 questions.")).toBeVisible();
      await expect(page.getByText("Showing 10 of 10")).toBeVisible();
    }, "UI-BANK-IMPORT");
  });

  test("exam authoring: draft without questions is not publishable (EXAM_NOT_READY); questions from the bank; publish", async ({ page }) => {
    const world = loadWorld();
    const options = examOptions("idcheck");
    const bankName = world.uiBankId ? `E2E UI bank ${world.runId}` : null;
    if (world.exams.idcheck) {
      record("INFO", "UI-EXAM-EXISTS", "main exam already exists in this world");
      return;
    }
    await teacherLogin(page);
    const sections = await navLabels(page);
    expect.soft(sections, "a teacher has no separate bank and grading sections").not.toContain(EN.nav.questions);
    expect.soft(sections).not.toContain(EN.nav.grading);
    await goTo(page, EN.nav.exams);
    let examId = "";

    await softStep("new exam: schedule, rules, devices, materials, visibility → Create draft", async () => {
      await page.getByRole("button", { name: "New exam" }).click();
      const form = page.locator("form.exam-form");
      await expect(form.getByRole("heading", { name: "New exam" })).toBeVisible();
      // A new exam opens on "Proctoring rules" (the exam's own AI rules come first); title and schedule are on "Basics".
      await examStep(page, "Basics");
      await form.getByLabel("Title", { exact: true }).fill(options.title);
      await form.getByLabel("Description for students", { exact: true }).fill(`E2E main exam, authored in the UI (${world.runId})`);
      await form.getByLabel("Window opens", { exact: true }).fill(await localInput(page, Date.now() - 10 * 60_000));
      await form.getByLabel("Window closes", { exact: true }).fill(await localInput(page, Date.now() + 6 * 3600_000));
      await form.getByLabel("Duration, min", { exact: true }).fill("60");
      await form.getByLabel("Attempts", { exact: true }).fill("1");
      await form.getByRole("checkbox", { name: "Shuffle the question order" }).check();
      await form.getByRole("checkbox", { name: "Shuffle answer options" }).check();
      // Devices, materials, visibility and consent are on the "Proctoring rules" step (same form).
      await examStep(page, "Proctoring rules");
      await expect(form.getByRole("checkbox", { name: "Camera", exact: true })).toBeChecked();
      await expect(form.getByRole("checkbox", { name: "Microphone", exact: true })).toBeChecked();
      // A new exam asks for the screen by default; this one goes without it (13 covers the screen).
      const screen = form.getByRole("checkbox", { name: "Screen sharing", exact: true });
      await expect(screen).toBeChecked();
      await screen.uncheck();
      const identity = form.getByRole("checkbox", { name: "Identity check", exact: true });
      record("INFO", "UI-EXAM-DEFAULT-IDENTITY", `identity check in a new exam: ${(await identity.isChecked()) ? "on" : "off"} by default`);
      await identity.check();
      await form.getByLabel("Allowed materials and resources", { exact: true }).fill(options.allowedMaterials!);
      // Chosen explicitly: the default visibility of new exams is a product setting that may change.
      const afterGrading = form.getByRole("radio", { name: /^After grading/ });
      record("INFO", "UI-EXAM-DEFAULT-VISIBILITY", `default result visibility in the form: ${(await afterGrading.isChecked()) ? "AFTER_GRADING" : "other"}`);
      await afterGrading.check();
      await expect(form.getByLabel("Data processing consent version", { exact: true })).toHaveValue("1.0");
      await expect(form.getByLabel("Proctoring policy"), "the policy version is chosen by an administrator only").toHaveCount(0);
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/v1/exams") && r.request().method() === "POST"),
        form.getByRole("button", { name: "Create draft" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(201);
      const exam = await response.json();
      examId = exam.id;
      expect(exam.status).toBe("DRAFT");
      expect(exam.requires_identity_check).toBe(true);
      expect(exam.randomize_questions && exam.randomize_options).toBe(true);
      expect(exam.results_visibility).toBe("AFTER_GRADING");
      await expect(page.locator("section.exam-workspace .workspace-title")).toContainText(options.title);
      await expect(page.locator("section.exam-workspace .workspace-title")).toContainText("Draft");
    }, "UI-EXAM-CREATE");
    if (!examId) return;

    await softStep("publishing a draft without questions: EXAM_NOT_READY with the reasons", async () => {
      await examStep(page, "Publication");
      await expect.soft(page.locator("section.exam-actions"), "the readiness checklist names the missing questions").toContainText("The exam has no questions");
      await page.locator("section.exam-actions").getByRole("button", { name: "Publish" }).click();
      const dialog = page.getByRole("dialog", { name: "Publish the exam?" });
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/exams/${examId}/publish`)),
        dialog.getByRole("button", { name: "Publish", exact: true }).click(),
      ]);
      expect(response.status()).toBe(409);
      const body = await response.json();
      expect(body.detail.code).toBe("EXAM_NOT_READY");
      expect(body.detail.errors.map((error: any) => error.code)).toContain("EXAM_NO_QUESTIONS");
      const actions = page.locator("section.exam-actions");
      await expect(actions.getByText("The exam cannot be published yet:")).toBeVisible();
      await expect(actions.getByText("Add at least one question.")).toBeVisible();
    }, "UI-EXAM-NOT-READY");

    await softStep("add the test questions of the bank with the picker; save the draft; add the open ones through the API", async () => {
      await examStep(page, "Basics");
      const form = page.locator("form.exam-form");
      await form.locator("details.picker-source > summary").click();
      if (bankName) await form.getByLabel("Bank", { exact: true }).selectOption({ label: bankName });
      const addAll = form.getByRole("button", { name: /^Add all found \(\d+\)$/ });
      await expect(addAll).toHaveText("Add all found (7)");
      await addAll.click();
      await expect(form.getByText(/Questions: 7, total points: 7/)).toBeVisible();
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/exams/${examId}`) && r.request().method() === "PATCH"),
        form.getByRole("button", { name: "Save draft" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      const picked = ((await response.json()).questions ?? []).map((question: any) => question.id);
      expect(picked).toHaveLength(7);
      // A teacher is offered automatically graded types only (no grading section). The later specs
      // grade open answers as well, so the three open questions are added past the UI.
      const open = ["SHORT_TEXT", "ESSAY", "IMAGE_FILE"].map((type) => loadWorld().questions[type].id);
      const exam = await apiAs(loadWorld().users.teacher).must("PATCH", `/exams/${examId}`, { question_ids: [...picked, ...open] });
      expect(exam.questions).toHaveLength(10);
      await page.reload();
      await goTo(page, EN.nav.exams);
      await page.getByRole("button", { name: `Open exam “${options.title}”` }).click();
    }, "UI-EXAM-QUESTIONS");

    await softStep("publish", async () => {
      await examStep(page, "Publication");
      await page.locator("section.exam-actions").getByRole("button", { name: "Publish" }).click();
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/exams/${examId}/publish`)),
        page.getByRole("dialog", { name: "Publish the exam?" }).getByRole("button", { name: "Publish", exact: true }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      await expect(page.locator(".workspace-title")).toContainText("Published");
      const exam = await apiAs(loadWorld().users.teacher).must("GET", `/exams/${examId}`);
      expect(exam.status).toBe("PUBLISHED");
      updateWorld((w) => {
        w.exams.idcheck = { id: examId, title: options.title, questionIds: (exam.questions ?? []).map((question: any) => question.id), resultsVisibility: "AFTER_GRADING" };
      });
    }, "UI-EXAM-PUBLISH");
  });

  test("assignment by group, accommodations, staff roles; PROCTOR staff cannot manage the exam", async ({ page, browser }) => {
    const world = loadWorld();
    const exam = world.exams.idcheck;
    test.skip(!exam, "main exam was not created in the UI");
    const group = world.groups.main;
    const student2 = await ensureUser("student2");
    const proctor = await ensureUser("proctor");
    const teacher2 = await ensureUser("teacher2");
    await teacherLogin(page);
    await goTo(page, EN.nav.exams);
    await page.getByRole("button", { name: `Open exam “${exam.title}”` }).click();
    const workspace = page.locator("section.exam-workspace");

    await softStep("Assignments: assign the group", async () => {
      expect(group, "group from 01").toBeTruthy();
      await examStep(page, "Assignments");
      await workspace.getByRole("tab", { name: "Students and groups" }).click();
      await workspace.getByLabel("Search groups", { exact: true }).fill(group.name);
      await workspace.getByRole("checkbox", { name: new RegExp(group.name) }).check();
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/exams/${exam.id}/assignments`) && r.request().method() === "POST"),
        workspace.getByRole("button", { name: "Assign (students: 0, groups: 1)" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(201);
      const result = page.getByText(/Assigned: \d+\. Already assigned: \d+\./);
      await expect(result).toBeVisible();
      const [created, skipped] = ((await result.innerText()).match(/\d+/g) ?? []).map(Number);
      expect(created + skipped, "both group members are assigned (new or already)").toBe(2);
      const list = await apiAs(loadWorld().users.teacher).must("GET", `/exams/${exam.id}/assignments`);
      const emails = list.items.map((item: any) => item.student_email);
      expect(emails).toEqual(expect.arrayContaining([loadWorld().users.student.email, student2.email]));
    }, "UI-ASSIGN-GROUP");

    await softStep("accommodations for student2: +15 min, head-turn check off, note", async () => {
      await workspace.getByRole("button", { name: `Edit accommodations: ${student2.full_name}` }).click();
      const form = workspace.getByRole("form", { name: `Accommodations: ${student2.full_name}` });
      await form.getByLabel("Extra time, min", { exact: true }).fill("15");
      await form.getByRole("checkbox", { name: "Gaze direction (head turns and tilt)" }).check();
      await form.getByLabel("Note for staff", { exact: true }).fill("E2E: extended time");
      const [response] = await Promise.all([
        page.waitForResponse((r) => /\/assignments\/[^/]+$/.test(r.url()) && r.request().method() === "PATCH"),
        form.getByRole("button", { name: "Save", exact: true }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      const row = workspace.locator("table tbody tr").filter({ hasText: student2.full_name });
      await expect(row).toContainText("+15 min");
      await expect(row).toContainText(/Turned off: .*head/i);
      const updated = await response.json();
      expect(updated.extra_time_minutes).toBe(15);
      expect(updated.accommodations?.disabled_detectors).toEqual(["head_pose"]);
    }, "UI-ASSIGN-ACCOMMODATIONS");

    await softStep("Staff: add the proctor with the exam role PROCTOR (UI)", async () => {
      await workspace.getByRole("tab", { name: "Staff" }).click();
      await workspace.getByLabel("Role in the exam", { exact: true }).selectOption("PROCTOR");
      await workspace.getByLabel("Search users", { exact: true }).fill(proctor.email);
      await workspace.getByRole("checkbox", { name: new RegExp(proctor.full_name) }).check();
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/exams/${exam.id}/staff`) && r.request().method() === "POST"),
        workspace.getByRole("button", { name: "Add staff (1)" }).click(),
      ]);
      expect([200, 201], await bodyText(response)).toContain(response.status());
      await expect(page.getByText("Staff added")).toBeVisible();
      const staff = workspace.locator("table").filter({ has: page.locator("caption", { hasText: "Exam staff" }) });
      await expect(staff.locator("tr").filter({ hasText: proctor.full_name })).toContainText("Proctor");
      // A TEACHER account as exam PROCTOR: the account search is independent of the exam role.
      const searchAmong = workspace.getByLabel("Search among accounts", { exact: true });
      if (await searchAmong.isVisible().catch(() => false)) {
        await workspace.getByLabel("Role in the exam", { exact: true }).selectOption("PROCTOR");
        await searchAmong.selectOption("TEACHER");
        await workspace.getByLabel("Search users", { exact: true }).fill(teacher2.email);
        await workspace.getByRole("checkbox", { name: new RegExp(teacher2.full_name) }).check();
        const [second] = await Promise.all([
          page.waitForResponse((r) => r.url().endsWith(`/exams/${exam.id}/staff`) && r.request().method() === "POST"),
          workspace.getByRole("button", { name: "Add staff (1)" }).click(),
        ]);
        expect([200, 201], await bodyText(second)).toContain(second.status());
        expect(JSON.parse(second.request().postData() ?? "{}").role).toBe("PROCTOR");
        await expect(staff.locator("tr").filter({ hasText: teacher2.full_name })).toContainText("Proctor");
      } else {
        await workspace.getByLabel("Search users", { exact: true }).fill(teacher2.email);
        await expect(workspace.getByRole("checkbox", { name: new RegExp(teacher2.full_name) })).toHaveCount(0);
        record("GAP", "UI-STAFF-PICKER-ROLE-FILTER", "Exam staff picker lists only accounts whose role equals the exam role: a TEACHER account cannot be added as exam PROCTOR staff in the UI, although the API accepts it", {
          code: "apps/web/src/components/admin/AssignStaffForm.tsx (UserPicker role={role})",
        });
        await apiAs(loadWorld().users.teacher).must("POST", `/exams/${exam.id}/staff`, { user_ids: [teacher2.id], role: "PROCTOR" });
      }
    }, "UI-STAFF-ADD");

    await softStep("teacher2 (PROCTOR on this exam): view only in the UI, 403 EXAM_MANAGE_FORBIDDEN from the API", async () => {
      const context = await newAppContext(browser);
      try {
        const other = await context.newPage();
        await uiLogin(other, teacher2.email, teacher2.password);
        await goTo(other, EN.nav.exams);
        const row = other.locator("table tbody tr").filter({ hasText: exam.title });
        await expect(row).toContainText("view only");
        await row.getByRole("button", { name: `Open exam “${exam.title}”` }).click();
        const ws = other.locator("section.exam-workspace");
        await expect(ws.locator(".workspace-title")).toContainText("view only");
        await expect(ws.getByRole("button", { name: "Publish" })).toHaveCount(0);
        await ws.getByRole("tab", { name: "Assignments" }).click();
        await expect(ws.getByText(/^Only the exam owner, exam teachers and administrators/)).toBeVisible();
        const patch = await apiAs(teacher2).patch(`/exams/${exam.id}`, { title: "hijacked" });
        expect(patch.status).toBe(403);
        expect(patch.json?.detail?.code).toBe("EXAM_MANAGE_FORBIDDEN");
        const assignments = await apiAs(teacher2).get(`/exams/${exam.id}/assignments`);
        expect(assignments.status, "assignments (with accommodations) are hidden from proctor staff").toBe(403);
      } finally {
        await context.close();
      }
    }, "UI-STAFF-PROCTOR-READONLY");

    await softStep("student2 sees the extra time in the list and on the rules screen (no attempt is created)", async () => {
      const context = await newAppContext(browser);
      try {
        const other = await context.newPage();
        await uiLogin(other, student2.email, student2.password);
        await goTo(other, EN.nav.exam);
        const row = other.locator("main table tbody tr").filter({ hasText: exam.title });
        await expect(row).toContainText("+15 min extra time");
        await row.getByRole("button", { name: `Start: ${exam.title}` }).click();
        await expect(other.getByRole("heading", { name: "Exam rules" })).toBeVisible();
        await expect(other.locator("main")).toContainText("60 min + 15 min extra time (75 min in total)");
        await expect(other.locator("main")).toContainText(examOptions("idcheck").allowedMaterials!);
        await expect(other.locator("main")).toContainText("Your score is shown after all answers have been reviewed.");
        await other.getByRole("button", { name: "Back to exams" }).click();
        const assignments = await apiAs(student2).must("GET", "/me/assignments");
        expect(assignments.find((item: any) => item.exam.id === exam.id)?.active_session ?? null, "the rules screen creates no attempt").toBeNull();
      } finally {
        await context.close();
      }
    }, "UI-RULES-EXTRA-TIME");
  });
});
