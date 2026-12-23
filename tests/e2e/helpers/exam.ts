import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { expect, type Locator, type Page, type Response } from "@playwright/test";

import { ApiClient, sleep } from "./api";
import { IMAGES_DIR } from "./env";
import { EN, goTo } from "./ui";

export const TYPE_BY_LABEL: Record<string, string> = {
  "Single choice": "SINGLE_CHOICE",
  "Multiple choice": "MULTIPLE_CHOICE",
  "True / false": "TRUE_FALSE",
  "Short answer": "SHORT_TEXT",
  Essay: "ESSAY",
  Number: "NUMERIC",
  Matching: "MATCHING",
  Ordering: "ORDERING",
  "Fill in the blank": "FILL_IN_THE_BLANK",
  File: "IMAGE_FILE",
};

export const UPLOAD_FILE = path.join(IMAGES_DIR, "empty.png");

export function uploadFileMeta() {
  const bytes = fs.readFileSync(UPLOAD_FILE);
  return {
    name: path.basename(UPLOAD_FILE),
    size: bytes.length,
    type: "image/png",
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  };
}

export function card(page: Page): Locator {
  return page.locator("article.question-card");
}

export function navButtons(page: Page): Locator {
  return page.locator("nav.question-nav ol li button");
}

export function syncBadge(page: Page): Locator {
  return page.locator("article.question-card .question-meta .badge");
}

export async function currentType(page: Page): Promise<string> {
  const label = (await card(page).locator(".question-type").innerText()).trim();
  const type = TYPE_BY_LABEL[label];
  if (!type) throw new Error(`unknown question type label "${label}"`);
  return type;
}

export async function openQuestion(page: Page, index: number): Promise<string> {
  const total = await navButtons(page).count();
  await navButtons(page).nth(index).click();
  await expect(card(page).locator(".eyebrow")).toHaveText(`Question ${index + 1} of ${total}`);
  return currentType(page);
}

/** Opens the first question of the given type; returns its index. */
export async function openQuestionOfType(page: Page, type: string): Promise<number> {
  const total = await navButtons(page).count();
  for (let index = 0; index < total; index += 1) {
    if ((await openQuestion(page, index)) === type) return index;
  }
  throw new Error(`no question of type ${type}`);
}

export async function waitSaved(page: Page, timeout = 25_000): Promise<void> {
  await expect(syncBadge(page)).toHaveText(/Saved on the server/, { timeout });
}

/** Answers the currently open question through the real controls ("correct" answers). */
export async function answerCurrent(page: Page, type: string, text?: string): Promise<void> {
  const current = card(page);
  switch (type) {
    case "SINGLE_CHOICE":
      await current.getByRole("radio", { name: "4", exact: true }).check();
      break;
    case "MULTIPLE_CHOICE":
      await current.getByRole("checkbox", { name: "2", exact: true }).check();
      await current.getByRole("checkbox", { name: "3", exact: true }).check();
      break;
    case "TRUE_FALSE":
      await current.getByRole("radio", { name: "True", exact: true }).check();
      break;
    case "SHORT_TEXT":
      await current.getByRole("textbox").fill(text ?? "Astana");
      break;
    case "ESSAY":
      await current.getByRole("textbox").fill(text ?? "Academic integrity means doing my own work honestly. (E2E)");
      break;
    case "NUMERIC":
      await current.getByRole("spinbutton").or(current.getByRole("textbox")).first().fill(text ?? "3.14");
      break;
    case "MATCHING":
      await current.getByLabel("Match for “Kazakhstan”").selectOption({ label: "Astana" });
      await current.getByLabel("Match for “France”").selectOption({ label: "Paris" });
      break;
    case "ORDERING": {
      // Bubble the items into ascending order with the "Move up" buttons; when the server's
      // (shuffled) order is already right, accept it explicitly.
      let moved = false;
      for (let pass = 0; pass < 6; pass += 1) {
        const texts = (await current.locator("ol.ordering li .grow").allInnerTexts()).map((value) => value.trim());
        const index = texts.findIndex((value, i) => i > 0 && Number(texts[i - 1]) > Number(value));
        if (index < 0) break;
        await current.getByRole("button", { name: `Move up: ${texts[index]}` }).click();
        moved = true;
      }
      const accept = current.getByRole("button", { name: "Answer in this order" });
      if (!moved || (await accept.isVisible().catch(() => false))) {
        if (await accept.isVisible().catch(() => false)) await accept.click();
      }
      break;
    }
    case "FILL_IN_THE_BLANK":
      await current.getByRole("textbox").fill(text ?? "H2O");
      break;
    case "IMAGE_FILE": {
      const [upload] = await Promise.all([
        page.waitForResponse((r) => /\/answers\/[^/]+\/file$/.test(r.url()) && r.request().method() === "PUT", { timeout: 30_000 }),
        current.locator('input[type="file"]').setInputFiles(UPLOAD_FILE),
      ]);
      expect([200, 201], `PUT answer file → ${upload.status()} ${await upload.text().catch(() => "")}`).toContain(upload.status());
      await expect(current.getByText(/File uploaded: empty\.png/)).toBeVisible({ timeout: 20_000 });
      break;
    }
    default:
      throw new Error(`no answer strategy for ${type}`);
  }
}

export interface DeliveryQuestion {
  id: string;
  options: Array<{ id: string; text: string; position: number }>;
  targets?: Array<{ index: number; text: string }>;
}

/** Expected server-side value of the "correct" UI answer, given the session's question payload. */
export function expectedValue(type: string, question: DeliveryQuestion, text?: string): unknown {
  const byText = (value: string) => question.options.find((option) => option.text === value)?.id;
  const targetIndex = (value: string) => question.targets?.find((target) => target.text === value)?.index;
  switch (type) {
    case "SINGLE_CHOICE":
      return byText("4");
    case "MULTIPLE_CHOICE":
      return [byText("2"), byText("3")];
    case "TRUE_FALSE":
      return true;
    case "SHORT_TEXT":
      return text ?? "Astana";
    case "ESSAY":
      return text ?? "Academic integrity means doing my own work honestly. (E2E)";
    case "NUMERIC":
      return Number(text ?? "3.14");
    case "MATCHING":
      return { [byText("Kazakhstan")!]: targetIndex("Astana"), [byText("France")!]: targetIndex("Paris") };
    case "ORDERING":
      return [byText("1"), byText("2"), byText("3")];
    case "FILL_IN_THE_BLANK":
      return text ?? "H2O";
    case "IMAGE_FILE":
      return uploadFileMeta();
    default:
      return undefined;
  }
}

/** Compares a stored IMAGE_FILE value with the uploaded fixture (file_id is server generated). */
export function fileValueMatches(value: any): boolean {
  const meta = uploadFileMeta();
  return Boolean(value && typeof value.file_id === "string" && value.name === meta.name && value.size === meta.size && value.type === meta.type && value.sha256 === meta.sha256);
}

export function assignmentRow(page: Page, examTitle: string): Locator {
  return page.locator("main table tbody tr").filter({ hasText: examTitle });
}

export function assignmentButton(page: Page, examTitle: string): Locator {
  return assignmentRow(page, examTitle).getByRole("button");
}

export const rulesHeading = (page: Page) => page.getByRole("heading", { name: "Exam rules" });

/**
 * From anywhere in the shell: Exams → the assignment row → Start (rules screen → "Continue to
 * preparation") or Resume. Returns the session id.
 */
export async function openAssignment(page: Page, examTitle: string, api: ApiClient): Promise<string> {
  await goTo(page, EN.nav.exam);
  const row = assignmentRow(page, examTitle);
  await expect(row).toHaveCount(1);
  const button = assignmentButton(page, examTitle);
  await expect(button).toBeEnabled();
  const label = (await button.innerText()).trim();
  await button.click();
  if (label === "Start" || label === "Rules") {
    await expect(rulesHeading(page)).toBeVisible();
    const [created] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/api/v1/sessions") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Continue to preparation" }).click(),
    ]);
    expect([201, 409], `POST /sessions → ${created.status()}`).toContain(created.status());
  }
  await expect(page.locator(".flow-header h3")).toHaveText(examTitle, { timeout: 30_000 });
  const assignments = await api.must("GET", "/me/assignments");
  const assignment = assignments.find((item: any) => item.exam.title === examTitle);
  const sessionId = assignment?.active_session?.id;
  if (!sessionId) throw new Error(`no active session after "${label}" for ${examTitle}`);
  return sessionId;
}

export function stepIndicator(page: Page): Locator {
  return page.locator("ol.steps li[aria-current=step]");
}

export async function passConsent(page: Page): Promise<void> {
  await expect(stepIndicator(page)).toContainText("Consent");
  const box = page.getByRole("checkbox", { name: /I have read the terms/ });
  await box.check();
  const [response] = await Promise.all([
    page.waitForResponse((r) => /\/sessions\/[^/]+\/consent$/.test(r.url()) && r.request().method() === "POST"),
    page.getByRole("button", { name: "Accept and continue" }).click(),
  ]);
  expect(response.status(), "POST consent").toBe(204);
}

export async function passSystemCheck(page: Page): Promise<Record<string, unknown>> {
  await expect(stepIndicator(page)).toContainText("System check");
  await page.getByRole("button", { name: "Run the check" }).click();
  const list = page.locator("ul.check-list");
  await expect(list.locator('li[data-state="checking"]')).toHaveCount(0, { timeout: 30_000 });
  const states = await list.locator("li").evaluateAll((items) =>
    items.map((item) => `${item.querySelector("b")?.textContent}: ${item.getAttribute("data-state")}`),
  );
  const continueButton = page.getByRole("button", { name: "Continue", exact: true });
  await expect(continueButton, `system check rows: ${states.join(", ")}`).toBeVisible();
  const [response] = await Promise.all([
    page.waitForResponse((r) => /\/sessions\/[^/]+\/system-check$/.test(r.url()) && r.request().method() === "POST"),
    continueButton.click(),
  ]);
  expect(response.status(), "POST system-check").toBe(200);
  return { states, request: JSON.parse(response.request().postData() ?? "{}"), response: await response.json() };
}

export interface IdentityOutcome {
  response: Response;
  details: any;
  livenessAttempts: number;
  skipped: boolean;
  /** `identity_decision` of the lifecycle response (MATCH / MANUAL_REVIEW / MISMATCH), when given. */
  decision?: string;
}

/**
 * Identity step with the liveness challenge. The fake camera shows a still face, so the
 * "turn your head" check cannot pass: it is started until the UI offers "Continue without the
 * movement check" (after 2 timeouts of 8 s, or 15 s without a good frame), then the photo is
 * taken and sent. `X-Identity-Details` of the upload is returned for assertions.
 */
export async function passIdentity(page: Page, scope: Locator = page.locator("body")): Promise<IdentityOutcome> {
  const startCamera = scope.getByTestId("identity-start-camera");
  if (await startCamera.isVisible().catch(() => false)) await startCamera.click();
  const video = scope.locator("video").first();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.videoWidth), { timeout: 20_000, message: "camera preview" }).toBeGreaterThan(0);
  const skip = scope.getByTestId("identity-liveness-skip");
  const startLiveness = scope.getByTestId("identity-liveness-start");
  let attempts = 0;
  const deadline = Date.now() + 90_000;
  while (!(await skip.isVisible().catch(() => false))) {
    if (Date.now() > deadline) throw new Error("liveness: the skip link never appeared");
    if ((await startLiveness.isVisible().catch(() => false)) && (await startLiveness.isEnabled().catch(() => false))) {
      await startLiveness.click();
      attempts += 1;
      await sleep(9_000);
    } else {
      await sleep(500);
    }
  }
  await skip.click();
  const capture = scope.getByTestId("identity-capture");
  await expect(capture).toBeEnabled({ timeout: 20_000 });
  await capture.click();
  const snapshot = scope.getByRole("img", { name: "Captured photo" });
  await expect(snapshot).toBeVisible();
  const [response] = await Promise.all([
    page.waitForResponse((r) => /\/sessions\/[^/]+\/identity-check$/.test(r.url()) && r.request().method() === "PUT"),
    scope.getByTestId("identity-send").click(),
  ]);
  expect(response.status(), `PUT identity-check: ${await response.text().catch(() => "")}`).toBe(200);
  const headers = response.request().headers();
  let details: any = null;
  try {
    const raw = headers["x-identity-details"] ?? "";
    details = JSON.parse(Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    details = null;
  }
  expect.soft(headers["content-type"]).toBe("image/jpeg");
  expect.soft(headers["x-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
  // Before the exam a MATCH / MANUAL_REVIEW result stays on screen for 2.5 s (result strip) and
  // then the flow moves on by itself; "Continue to the next step" skips the pause. The recapture
  // form during the exam has no such strip (the button never appears, nothing is clicked).
  const decision = ((await response.json().catch(() => null)) as { identity_decision?: string } | null)?.identity_decision;
  if (decision === "MATCH" || decision === "MANUAL_REVIEW") {
    const next = scope.getByRole("button", { name: "Continue to the next step", exact: true });
    await next
      .waitFor({ state: "visible", timeout: 2_000 })
      .then(() => next.click({ timeout: 2_000 }))
      .catch(() => undefined);
  }
  return { response, details, livenessAttempts: attempts, skipped: true, decision };
}

export async function startExam(page: Page): Promise<void> {
  await expect(stepIndicator(page)).toContainText("Ready");
  const start = page.getByTestId("exam-start");
  // Each browser prompt needs its own user gesture: with screen sharing the first click shares the
  // screen, the second one starts the attempt.
  if ((await start.innerText()).includes("Share entire screen")) {
    await start.click();
    await expect(start, "the screen is shared, the attempt can be started").toContainText("Start exam");
  }
  const [response] = await Promise.all([
    page.waitForResponse((r) => /\/sessions\/[^/]+\/start$/.test(r.url()) && r.request().method() === "POST"),
    start.click(),
  ]);
  expect(response.status(), "POST start").toBe(200);
  await expect(page.locator(".exam-runner")).toBeVisible({ timeout: 30_000 });
}

/** Valid `X-Identity-Details` for API fallbacks (liveness not attempted). */
export function identityDetailsHeader(): string {
  const details = { liveness: { challenge: "turn-head-left-right", passed: false, duration_ms: 0, attempts: 0, reason: "NOT_ATTEMPTED" }, quality: 0.8, faces: 1, confidence: 0.9 };
  return Buffer.from(JSON.stringify(details)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const SYSTEM_CHECK_OK = {
  camera: true,
  microphone: true,
  screen_share: false,
  browser_supported: true,
  network_ok: true,
  performance_ok: true,
  details: { source: "e2e-api-fallback" },
};

/** Moves a session forward through the API (fallback when a UI step is broken). */
export async function apiAdvance(api: ApiClient, sessionId: string, until: "READY" | "IN_PROGRESS" = "IN_PROGRESS"): Promise<void> {
  const status = async () => (await api.must("GET", `/sessions/${sessionId}`)).status as string;
  let current = await status();
  if (current === "CREATED") {
    await api.req("POST", `/sessions/${sessionId}/consent`, { accepted: true, policy_version: "1.0" });
    current = await status();
  }
  if (current === "CREATED" || current === "SYSTEM_CHECK") {
    await api.must("POST", `/sessions/${sessionId}/system-check`, SYSTEM_CHECK_OK);
    current = await status();
  }
  if (current === "IDENTITY_CHECK") {
    const jpeg = fs.readFileSync(path.join(IMAGES_DIR, "face.jpg"));
    const sha = crypto.createHash("sha256").update(jpeg).digest("hex");
    const result = await api.req("PUT", `/sessions/${sessionId}/identity-check`, undefined, {
      raw: jpeg,
      headers: { "Content-Type": "image/jpeg", "X-Content-Sha256": sha, "X-Identity-Details": identityDetailsHeader() },
    });
    if (!result.ok) throw new Error(`identity-check → ${result.status} ${result.text}`);
    current = await status();
  }
  if (current === "READY" && until === "IN_PROGRESS") {
    await api.must("POST", `/sessions/${sessionId}/start`);
  }
}

/** Creates (or reuses) the student's session of an exam through the API. */
export async function apiOpenSession(api: ApiClient, examId: string): Promise<string> {
  const assignments = await api.must("GET", "/me/assignments");
  const assignment = assignments.find((item: any) => item.exam.id === examId);
  if (!assignment) throw new Error(`exam ${examId} not assigned`);
  if (assignment.active_session) return assignment.active_session.id;
  const created = await api.req("POST", "/sessions", { assignment_id: assignment.id });
  if (created.status === 201) return created.json.id;
  if (created.json?.detail?.code === "SESSION_ALREADY_OPEN") return created.json.detail.session_id;
  throw new Error(`POST /sessions → ${created.status} ${created.text}`);
}

/** Parses the exam timer ("mm:ss" or "h:mm:ss") into milliseconds. */
export async function timerMs(page: Page): Promise<number> {
  const text = (await page.locator(".exam-timer [role=timer]").innerText()).trim();
  const parts = text.split(":").map(Number);
  if (parts.some((part) => Number.isNaN(part))) return Number.NaN;
  const seconds = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
  return seconds * 1000;
}

/** Submits from the runner through the confirmation dialog; returns the /submit response. */
export async function submitFromRunner(page: Page): Promise<Response> {
  await page.locator(".runner-side").getByRole("button", { name: "Finish the exam" }).click();
  const dialog = page.getByRole("dialog", { name: "Finish the exam?" });
  await expect(dialog).toBeVisible();
  const [response] = await Promise.all([
    page.waitForResponse((r) => /\/sessions\/[^/]+\/submit$/.test(r.url()), { timeout: 60_000 }),
    dialog.getByRole("button", { name: "Finish the exam" }).click(),
  ]);
  return response;
}

/** Exams → "Start: <title>" → rules screen → "Continue to preparation"; returns the new session id. */
export async function startFromRules(page: Page, examTitle: string): Promise<string> {
  await goTo(page, EN.nav.exam);
  const button = page.getByRole("button", { name: `Start: ${examTitle}`, exact: true });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(rulesHeading(page)).toBeVisible();
  const [created] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/v1/sessions") && r.request().method() === "POST"),
    page.getByRole("button", { name: "Continue to preparation" }).click(),
  ]);
  expect(created.status(), "POST /sessions").toBe(201);
  return (await created.json()).id as string;
}
