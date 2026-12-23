import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { namelessControls, unlabeledFormControls } from "../helpers/a11y";
import { adminCredentials, throttleLogin } from "../helpers/api";
import { ORG_SLUG } from "../helpers/env";
import { card, navButtons } from "../helpers/exam";
import { record } from "../helpers/findings";
import { apiAs, ensureAssigned, ensureExam, ensureReady, examOptions } from "../helpers/seed";
import { softStep } from "../helpers/steps";
import { nextTotp } from "../helpers/totp";
import { EN, goTo, nav, uiLogin } from "../helpers/ui";

async function focused(page: Page): Promise<string> {
  return page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    if (!element || element === document.body) return "body";
    const label = element.getAttribute("aria-label") ?? (element as HTMLInputElement).labels?.[0]?.textContent ?? element.textContent ?? "";
    return `${element.tagName.toLowerCase()}${element.getAttribute("name") ? `[name=${element.getAttribute("name")}]` : ""}${element.id === "main" ? "#main" : ""}:${label.trim().slice(0, 40)}`;
  });
}

async function tabUntil(page: Page, predicate: (description: string) => boolean, max = 25): Promise<string[]> {
  const visited: string[] = [];
  for (let i = 0; i < max; i += 1) {
    await page.keyboard.press("Tab");
    const description = await focused(page);
    visited.push(description);
    if (predicate(description)) return visited;
  }
  throw new Error(`focus never reached the target; visited: ${visited.join(" → ")}`);
}

test.describe("11 — accessibility: keyboard-only flows and accessible names", () => {
  test("keyboard-only sign-in with the MFA code; skip link; named controls on every administrator page", async ({ page }) => {
    const admin = adminCredentials();
    await page.goto("/");
    await expect(page.locator('input[name="password"]')).toBeVisible();
    // The organisation field exists only in a web build without VITE_ORGANIZATION (lib/organization.ts).
    const order = await tabUntil(page, (d) => d.startsWith("input[name=organization]") || d.startsWith("input[name=email]"));
    record("INFO", "A11Y-LOGIN-TAB-ORDER", "focus order until the first sign-in field", order);
    if ((await focused(page)).startsWith("input[name=organization]")) {
      await page.keyboard.press("Control+A");
      await page.keyboard.type(ORG_SLUG);
      await page.keyboard.press("Tab");
    }
    expect(await focused(page)).toMatch(/^input\[name=email\]/);
    await page.keyboard.type(admin.email);
    await page.keyboard.press("Tab");
    expect(await focused(page)).toMatch(/^input\[name=password\]/);
    await page.keyboard.type(admin.password);
    await throttleLogin(admin.email, "ui-keyboard");
    await page.keyboard.press("Enter");

    await softStep("MFA step: the code field gets the focus; Enter confirms", async () => {
      await expect(page.getByRole("heading", { name: "Confirm sign-in" })).toBeVisible();
      expect(await focused(page), "focus is in the code field").toMatch(/^input:Code from the app/);
      const { code } = await nextTotp(admin.totpSecret!, "keyboard");
      await page.keyboard.type(code);
      await page.keyboard.press("Enter");
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
    }, "A11Y-MFA-KEYBOARD");
    if (!(await page.locator(".app-shell").isVisible().catch(() => false))) await uiLogin(page, admin.email, admin.password, { totpSecret: admin.totpSecret });

    await softStep("skip link is the first stop and moves focus to <main>", async () => {
      await page.reload();
      await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
      await page.keyboard.press("Tab");
      expect(await focused(page)).toMatch(/^a:Skip to content/);
      await page.keyboard.press("Enter");
      expect(await focused(page)).toMatch(/#main/);
    });

    await softStep("navigation buttons are reachable and operable with the keyboard", async () => {
      await nav(page).getByRole("button", { name: EN.nav.overview }).focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await expect(nav(page).locator("button[aria-current=page]")).not.toHaveText(/Overview/);
    });

    await softStep("every control of the administrator pages has an accessible name", async () => {
      const problems: string[] = [];
      for (const label of [
        EN.nav.overview,
        EN.nav.monitoring,
        EN.nav.review,
        EN.nav.questions,
        EN.nav.exams,
        EN.nav.grading,
        EN.nav.appeals,
        EN.nav.users,
        EN.nav.audit,
        EN.nav.policies,
        EN.nav.reports,
        EN.nav.ai,
        EN.nav.integrations,
        EN.nav.account,
      ]) {
        await goTo(page, label);
        await page.waitForTimeout(700);
        for (const item of await namelessControls(page)) problems.push(`${label}: ${item}`);
        for (const item of await unlabeledFormControls(page, "main")) problems.push(`${label}: ${item}`);
      }
      for (const tab of ["Groups", "CSV import"]) {
        await goTo(page, EN.nav.users);
        await page.getByRole("tab", { name: tab }).click();
        for (const item of await namelessControls(page)) problems.push(`Users/${tab}: ${item}`);
        for (const item of await unlabeledFormControls(page, "main")) problems.push(`Users/${tab}: ${item}`);
      }
      expect.soft(problems, "controls without an accessible name").toEqual([]);
    }, "A11Y-ADMIN-NAMES");
  });

  test("login page controls have accessible names (RU default)", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator('input[name="password"]')).toBeVisible();
    expect.soft(await namelessControls(page)).toEqual([]);
    expect.soft(await unlabeledFormControls(page)).toEqual([]);
    // The organisation field exists only in a build without a fixed VITE_ORGANIZATION.
    if (await page.locator("details.auth-org").count()) await expect(page.getByLabel("Organisation (slug)")).toBeVisible();
    await expect(page.getByRole("textbox", { name: /^Login or email/ })).toBeVisible();
    await expect(page.locator('input[name="password"]')).toHaveAccessibleName(/^Password/);
  });

  test("exam with the keyboard: rules, consent, system check, navigator arrows, answers, submit dialog focus", async ({ page }) => {
    test.setTimeout(5 * 60_000);
    const teacher = apiAs(await ensureReady("teacher"));
    const student = await ensureReady("student");
    const exam = await ensureExam(teacher, "a11y", examOptions("a11y"));
    await ensureAssigned(teacher, exam.id, [student.id]);
    await uiLogin(page, student.email, student.password);
    await goTo(page, EN.nav.exam);
    await page.getByRole("button", { name: `Start: ${exam.title}` }).focus();
    await page.keyboard.press("Enter");

    await softStep("rules, consent, system check and start with the keyboard", async () => {
      const proceed = page.getByRole("button", { name: "Continue to preparation" });
      await proceed.focus();
      await page.keyboard.press("Enter");
      const checkbox = page.getByRole("checkbox", { name: /I have read the terms/ });
      await checkbox.focus();
      await page.keyboard.press("Space");
      await expect(checkbox).toBeChecked();
      await page.getByRole("button", { name: "Accept and continue" }).focus();
      await page.keyboard.press("Enter");
      const run = page.getByRole("button", { name: "Run the check" });
      await run.focus();
      await page.keyboard.press("Enter");
      const next = page.getByRole("button", { name: "Continue", exact: true });
      await expect(next).toBeVisible({ timeout: 30_000 });
      await next.focus();
      await page.keyboard.press("Enter");
      const start = page.getByTestId("exam-start");
      await start.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator(".exam-runner")).toBeVisible({ timeout: 30_000 });
    }, "A11Y-KEYBOARD-START");

    await softStep("navigator: arrow keys move between questions and keep focus", async () => {
      const total = await navButtons(page).count();
      await navButtons(page).first().focus();
      await page.keyboard.press("ArrowRight");
      await expect(card(page).locator(".eyebrow")).toHaveText(`Question 2 of ${total}`);
      expect(await focused(page)).toContain("Question 2 of");
      await page.keyboard.press("ArrowDown");
      await expect(card(page).locator(".eyebrow")).toHaveText(`Question 3 of ${total}`);
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowUp");
      await expect(card(page).locator(".eyebrow")).toHaveText(`Question 1 of ${total}`);
    }, "A11Y-NAVIGATOR");

    await softStep("answer every question with the keyboard only", async () => {
      const total = await navButtons(page).count();
      for (let index = 0; index < total; index += 1) {
        await navButtons(page).nth(index).focus();
        await page.keyboard.press("Enter");
        const label = (await card(page).locator(".question-type").innerText()).trim();
        if (label === "Single choice" || label === "True / false" || label === "Multiple choice") {
          await card(page).locator("input[type=radio], input[type=checkbox]").first().focus();
          await page.keyboard.press("Space");
        } else if (label === "Matching") {
          await card(page).locator("select").first().focus();
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Tab");
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("ArrowDown");
        } else if (label === "Ordering") {
          await card(page).getByRole("button", { name: /Move down/ }).first().focus();
          await page.keyboard.press("Enter");
        }
        await expect(card(page).locator(".question-meta .badge"), `${label} saved`).toHaveText(/Saved on the server|Saved locally|Synchronising/, { timeout: 15_000 });
      }
      await expect(page.locator(".question-progress")).toHaveText(`Answered ${total} of ${total}`, { timeout: 15_000 });
    }, "A11Y-KEYBOARD-ANSWERS");

    await softStep("submit dialog: focus on the safe action, Escape cancels, Enter on “Finish the exam” submits (regression BUG-22)", async () => {
      await page.locator(".runner-side").getByRole("button", { name: "Finish the exam" }).focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Finish the exam?" });
      await expect(dialog).toBeVisible();
      expect(await focused(page), "focus starts on “Back to the exam”").toMatch(/^button:Back to the exam/);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await page.locator(".runner-side").getByRole("button", { name: "Finish the exam" }).focus();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Finish the exam" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("section.result-card")).toBeVisible({ timeout: 20_000 });
    }, "A11Y-DIALOG");

    await softStep("result, My results and account pages have named controls", async () => {
      const problems = await namelessControls(page);
      await page.locator("section.result-card").getByRole("button", { name: "My results" }).click();
      await expect(page.getByRole("heading", { level: 1, name: "My results" })).toBeVisible();
      problems.push(...(await namelessControls(page)).map((item) => `My results: ${item}`));
      await goTo(page, EN.nav.account);
      problems.push(...(await namelessControls(page)).map((item) => `Account: ${item}`));
      problems.push(...(await unlabeledFormControls(page, "main")).map((item) => `Account: ${item}`));
      expect.soft(problems).toEqual([]);
    });
  });
});
