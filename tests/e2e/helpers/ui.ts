import { expect, type Locator, type Page, type Response } from "@playwright/test";

import { sleep, throttleLogin } from "./api";
import { ORG_SLUG } from "./env";
import { markStepUsed, nextTotp, normaliseSecret } from "./totp";

/** English UI strings (apps/web/src/locales/en/*.json) used as selectors. */
export const EN = {
  nav: {
    overview: "Overview",
    exam: "Exams",
    results: "My results",
    monitoring: "Monitoring",
    review: "Session review",
    questions: "Question bank",
    exams: "Exam management",
    grading: "Grading",
    appeals: "Appeals",
    users: "Users",
    audit: "Audit log",
    policies: "Policies",
    /** The former "Reports" section (ReportsPage) is labelled "Analytics" since the redesign. */
    reports: "Analytics",
    ai: "AI centre",
    integrations: "Integrations",
    account: "Account",
    logout: "Sign out",
  },
};

export function nav(page: Page): Locator {
  return page.locator("aside.sidebar nav");
}

/** "Back to exams" of the immersive student flow header (shown while the attempt is not running). */
export function flowBackButton(page: Page): Locator {
  return page.locator(".app-shell.immersive .flow-header").getByRole("button", { name: "Back to exams", exact: true });
}

/**
 * The student's pre-exam checks, the attempt and its result are "immersive": the sidebar is not
 * rendered. Leaves the flow through its own header ("Back to exams") so that the sidebar is back;
 * no-op outside the flow. A running attempt has no way back (navigation is locked by design).
 */
export async function leaveExamFlow(page: Page): Promise<void> {
  if (!(await page.locator(".app-shell.immersive").isVisible().catch(() => false))) return;
  await flowBackButton(page).click();
  await expect(page.locator("aside.sidebar")).toBeVisible();
}

export async function goTo(page: Page, label: string): Promise<void> {
  await leaveExamFlow(page);
  await nav(page).getByRole("button", { name: label, exact: true }).click();
  await expect(nav(page).getByRole("button", { name: label, exact: true })).toHaveAttribute("aria-current", "page");
}

export async function navLabels(page: Page): Promise<string[]> {
  return (await nav(page).locator("button .nav-label").allInnerTexts()).map((text) => text.trim());
}

export function isLoginResponse(response: Response): boolean {
  return response.url().includes("/api/v1/auth/login") && response.request().method() === "POST";
}

function isPost(path: RegExp) {
  return (response: Response) => path.test(new URL(response.url()).pathname) && response.request().method() === "POST";
}

export interface SetupPlan {
  /** Current (temporary) password; the forced-change form no longer asks for it (kept for API fallbacks). */
  currentPassword?: string;
  newPassword?: string;
  /** Called before the new password is submitted (persist it first: the change may succeed even if the test dies). */
  onPassword?: (password: string) => void;
  /** Called as soon as the TOTP secret is shown (before it is enabled). */
  onSecret?: (secret: string) => void;
  /** Called with the recovery codes once MFA is enabled. */
  onRecoveryCodes?: (codes: string[]) => void;
}

export interface SetupResult {
  password?: string;
  totpSecret?: string;
  recoveryCodes?: string[];
  steps: string[];
}

export interface UiLoginOptions {
  org?: string;
  /** Default true: the login must end in the application shell. */
  expectSuccess?: boolean;
  navigate?: boolean;
  /** TOTP secret for the MFA step. */
  totpSecret?: string | null;
  /** Use this recovery code at the MFA step instead of a TOTP code. */
  recoveryCode?: string;
  /** Complete a forced account setup (temporary password, MFA enrollment) in the UI. */
  setup?: SetupPlan;
}

export interface UiLoginResult {
  response: Response;
  mfa: boolean;
  setup: SetupResult | null;
}

const appShell = (page: Page) => page.locator(".app-shell");
const setupPasswordHeading = (page: Page) => page.getByRole("heading", { name: "Change your temporary password" });
const setupMfaHeading = (page: Page) => page.getByRole("heading", { name: "Set up two-factor authentication" });
const setupFaceHeading = (page: Page) => page.getByRole("heading", { name: "Reference face photo" });
const mfaHeading = (page: Page) => page.getByRole("heading", { name: "Confirm sign-in" });

/** Waits until the login flow shows one of its outcomes. */
type Outcome = "shell" | "mfa" | "setup-password" | "setup-mfa" | "setup-face" | "error";

/** Waits until the login flow shows one of its outcomes (ignoring `exclude`: the step just left). */
async function loginOutcome(page: Page, exclude: Outcome[] = []): Promise<Outcome> {
  const candidates: Array<[Locator, Outcome]> = [
    [appShell(page), "shell"],
    [mfaHeading(page), "mfa"],
    [setupPasswordHeading(page), "setup-password"],
    [setupMfaHeading(page), "setup-mfa"],
    [setupFaceHeading(page), "setup-face"],
    [page.locator(".login-card .alert.error, .login-card [role=alert]"), "error"],
  ];
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    for (const [locator, name] of candidates) {
      if (exclude.includes(name)) continue;
      if (await locator.first().isVisible().catch(() => false)) return name;
    }
    await sleep(200);
  }
  throw new Error("login flow: no outcome (shell / MFA / setup / error) within 30 s");
}

/** Types a code at the MFA step of the login page; retries once with the next step. */
export async function answerMfaChallenge(page: Page, totpSecret?: string | null, recoveryCode?: string): Promise<Response> {
  await expect(mfaHeading(page)).toBeVisible();
  if (recoveryCode) {
    await page.getByRole("button", { name: "No access to your phone? Use a recovery code" }).click();
    await page.getByLabel("Recovery code", { exact: true }).fill(recoveryCode);
    const [response] = await Promise.all([page.waitForResponse(isPost(/\/auth\/mfa\/verify$/)), page.getByRole("button", { name: "Confirm", exact: true }).click()]);
    return response;
  }
  if (!totpSecret) throw new Error("MFA step shown but no TOTP secret is known");
  let last: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { code } = await nextTotp(totpSecret, "ui login");
    await page.getByLabel("Code from the app", { exact: true }).fill(code);
    const [response] = await Promise.all([page.waitForResponse(isPost(/\/auth\/mfa\/verify$/)), page.getByRole("button", { name: "Confirm", exact: true }).click()]);
    last = response;
    if (response.status() === 200) return response;
    const body = await response.text().catch(() => "");
    if (response.status() === 401 && body.includes("MFA_CODE_INVALID")) continue;
    if (response.status() === 429) {
      await sleep((Number(response.headers()["retry-after"] ?? "30") || 30) * 1000 + 500);
      continue;
    }
    return response;
  }
  return last!;
}

/**
 * Completes the forced account setup shown after sign-in: temporary password change and/or MFA
 * enrollment with recovery codes. Returns what changed (to be stored in .state).
 */
export async function completeSetupUi(page: Page, plan: SetupPlan): Promise<SetupResult> {
  const result: SetupResult = { steps: [] };
  let outcome = await loginOutcome(page);
  if (outcome === "setup-password") {
    if (!plan.newPassword) throw new Error("setup: password change required but no new password given");
    await page.getByLabel("New password", { exact: true }).fill(plan.newPassword);
    await page.getByLabel("Repeat the new password", { exact: true }).fill(plan.newPassword);
    plan.onPassword?.(plan.newPassword);
    const [response] = await Promise.all([
      page.waitForResponse(isPost(/\/account\/password$/)),
      page.getByRole("button", { name: "Change password", exact: true }).click(),
    ]);
    expect(response.status(), `POST /account/password: ${await response.text().catch(() => "")}`).toBe(200);
    result.password = plan.newPassword;
    result.steps.push("password");
    outcome = await loginOutcome(page, ["setup-password", "error"]);
  }
  if (outcome === "setup-mfa") {
    const enrolled = await enrollMfaUi(page, page.locator("body"), plan);
    Object.assign(result, enrolled);
    result.steps.push("mfa");
    outcome = await loginOutcome(page, ["setup-mfa", "error"]);
  }
  if (outcome === "setup-face") {
    await enrollFaceUi(page);
    result.steps.push("face");
    outcome = await loginOutcome(page, ["setup-face", "error"]);
  }
  expect(outcome, "account setup ends in the application").toBe("shell");
  return result;
}

/**
 * Reference face photo at first sign-in (students): consent → camera → the fake camera shows a
 * still face, so the movement check is skipped once the UI offers it → photo → send.
 */
export async function enrollFaceUi(page: Page): Promise<Response> {
  await page.getByRole("checkbox", { name: /I consent to the processing of my biometric data/ }).check();
  await page.getByTestId("identity-start-camera").click();
  const video = page.locator("video").first();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.videoWidth), { timeout: 20_000, message: "camera preview" }).toBeGreaterThan(0);
  const skip = page.getByTestId("identity-liveness-skip");
  const startLiveness = page.getByTestId("identity-liveness-start");
  const deadline = Date.now() + 90_000;
  while (!(await skip.isVisible().catch(() => false))) {
    if (Date.now() > deadline) throw new Error("face enrollment: the skip link never appeared");
    if ((await startLiveness.isVisible().catch(() => false)) && (await startLiveness.isEnabled().catch(() => false))) {
      await startLiveness.click();
      await sleep(9_000);
    } else {
      await sleep(500);
    }
  }
  await skip.click();
  const capture = page.getByTestId("identity-capture");
  await expect(capture).toBeEnabled({ timeout: 20_000 });
  await capture.click();
  const [response] = await Promise.all([
    page.waitForResponse((r) => /\/account\/face-reference$/.test(r.url()) && r.request().method() === "PUT"),
    page.getByTestId("identity-send").click(),
  ]);
  expect(response.status(), `PUT /account/face-reference: ${await response.text().catch(() => "")}`).toBe(200);
  return response;
}

/**
 * MFA enrollment widget (setup flow and Account page): "Set up the app" → secret from the page
 * → 6-digit code → "Enable" → recovery codes → "I have saved…" → "Continue".
 */
export async function enrollMfaUi(
  page: Page,
  scope: Locator = page.locator("body"),
  hooks: Pick<SetupPlan, "onSecret" | "onRecoveryCodes"> = {},
): Promise<{ totpSecret: string; recoveryCodes: string[] }> {
  const [setup] = await Promise.all([
    page.waitForResponse(isPost(/\/account\/mfa\/setup$/)),
    scope.getByRole("button", { name: "Set up the app", exact: true }).click(),
  ]);
  expect(setup.status(), "POST /account/mfa/setup").toBe(200);
  const shown = normaliseSecret(await scope.locator(".secret-row code").innerText());
  const fromApi = normaliseSecret(((await setup.json()) as { secret: string }).secret);
  expect(shown, "secret shown for manual entry = secret issued by the API").toBe(fromApi);
  hooks.onSecret?.(shown);
  await expect(scope.getByRole("img", { name: "QR code for connecting an authenticator app" })).toBeVisible();
  let enabled: Response | null = null;
  for (let attempt = 0; attempt < 3 && !enabled; attempt += 1) {
    const { code, step } = await nextTotp(shown, "enable");
    await scope.getByLabel("Enter the 6-digit code shown by the app.", { exact: true }).fill(code);
    const [response] = await Promise.all([
      page.waitForResponse(isPost(/\/account\/mfa\/enable$/)),
      scope.getByRole("button", { name: "Enable", exact: true }).click(),
    ]);
    if (response.status() === 200) {
      markStepUsed(shown, step);
      enabled = response;
    }
  }
  expect(enabled, "POST /account/mfa/enable accepted a TOTP code").not.toBeNull();
  const panel = page.getByRole("list", { name: "List of recovery codes" });
  await expect(panel).toBeVisible();
  const recoveryCodes = (await panel.locator("code").allInnerTexts()).map((code) => code.trim());
  expect(recoveryCodes, "10 recovery codes shown").toHaveLength(10);
  hooks.onRecoveryCodes?.(recoveryCodes);
  const continueButton = page.getByRole("button", { name: "Continue", exact: true });
  await expect(continueButton, "Continue is disabled until the codes are confirmed as saved").toBeDisabled();
  await page.getByRole("checkbox", { name: "I have saved the recovery codes" }).check();
  await continueButton.click();
  return { totpSecret: shown, recoveryCodes };
}

/**
 * The organisation field sits in a folded «Organisation (slug)» block that stays open until an
 * organisation is remembered; unfold it before filling. A web build with VITE_ORGANIZATION set (the
 * default, university) has no such block and signs in to that organisation.
 */
export async function fillOrganization(form: Locator, org: string): Promise<void> {
  const block = form.locator("details.auth-org");
  if (!(await block.count())) return;
  if (!(await block.evaluate((element) => (element as HTMLDetailsElement).open))) {
    await block.locator("summary").click();
  }
  await form.locator('input[name="organization"]').fill(org);
}

/**
 * Signs in through the real login form (password → MFA code → forced setup when requested).
 * Respects the per-account login rate limit (throttle + retry after 429).
 */
export async function uiLogin(page: Page, email: string, password: string, options: UiLoginOptions = {}): Promise<UiLoginResult> {
  const { org = ORG_SLUG, expectSuccess = true, navigate = true } = options;
  const form = page.locator("form").filter({ has: page.locator('input[name="password"]') });
  if (navigate) {
    await page.goto("/");
    // A session restored from the refresh cookie opens the app directly: sign out first.
    await expect(form.or(appShell(page)).first()).toBeVisible({ timeout: 30_000 });
    if (await appShell(page).isVisible().catch(() => false)) await uiLogout(page);
  }
  await expect(form).toBeVisible({ timeout: 30_000 });
  await fillOrganization(form, org);
  await form.locator('input[name="email"]').fill(email);
  await form.locator('input[name="password"]').fill(password);
  let response: Response | null = null;
  for (let attempt = 0; ; attempt += 1) {
    await throttleLogin(email, "ui");
    [response] = await Promise.all([page.waitForResponse(isLoginResponse), form.locator('button[type="submit"]').click()]);
    if (response.status() === 429 && attempt < 4) {
      const retry = Number(response.headers()["retry-after"] ?? "60");
      await sleep((Number.isFinite(retry) ? retry : 60) * 1000 + 500);
      continue;
    }
    break;
  }
  const result: UiLoginResult = { response: response!, mfa: false, setup: null };
  if (response!.status() !== 200) {
    if (expectSuccess) expect(response!.status(), `login ${email}`).toBe(200);
    return result;
  }
  const body = (await response!.json().catch(() => ({}))) as { mfa_required?: boolean };
  if (body.mfa_required) {
    result.mfa = true;
    const verify = await answerMfaChallenge(page, options.totpSecret, options.recoveryCode);
    if (verify.status() !== 200) {
      if (expectSuccess) expect(verify.status(), `MFA verify ${email}: ${await verify.text().catch(() => "")}`).toBe(200);
      return result;
    }
  }
  const outcome = await loginOutcome(page, result.mfa ? ["mfa", "error"] : []);
  if (outcome === "setup-face" && !options.setup) {
    // Only the reference face photo is missing (a student whose password is already set).
    result.setup = await completeSetupUi(page, {});
    return result;
  }
  if (outcome === "setup-password" || outcome === "setup-mfa" || outcome === "setup-face") {
    if (options.setup) result.setup = await completeSetupUi(page, { currentPassword: password, ...options.setup });
    else if (expectSuccess) throw new Error(`login ${email}: account setup required (${outcome}) but no setup plan given`);
    return result;
  }
  if (expectSuccess) {
    expect(outcome, `login ${email} ends in the application shell`).toBe("shell");
  }
  return result;
}

export async function uiLogout(page: Page): Promise<void> {
  await leaveExamFlow(page);
  // "Sign out" lives in the user menu of the top bar (avatar → menu).
  await page.locator("header.topbar .user-menu-toggle").click();
  await page.locator("header.topbar button.logout").click();
  await expect(page.locator('input[name="password"]')).toBeVisible({ timeout: 15_000 });
}

/** Status-bar item of the proctoring bar (camera / microphone / screen / network / ai / full screen). */
export function proctoringItem(page: Page, label: string): Locator {
  const exact = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
  return page.locator("section.proctoring-bar li").filter({ has: page.locator(".status-label", { hasText: exact }) });
}

/** Notice/alert region of the current page with the given text. */
export function alertWith(page: Page, text: string | RegExp): Locator {
  return page.locator(".alert, [role=alert], [role=status]").filter({ hasText: text });
}

/** Response body for assertion messages (never throws: evicted/204 bodies give ""). */
export async function bodyText(response: Response): Promise<string> {
  return response.text().catch(() => "");
}
