import fs from "node:fs";
import path from "node:path";

import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

/**
 * Smoke scenarios for the screens changed in the October 2026 UI pass (Russian UI, demo stand):
 * users page (role filter legible, role tags), teacher's groups page hint, exam participants card
 * built from group links, student's empty exams screen, forced password change without the
 * temporary password, session review without the removed blocks.
 */

const ORG = process.env.SMOKE_ORG ?? "university";
const SHOTS = path.resolve(__dirname, "../artifacts/smoke");
const ACCOUNTS_FILE = process.env.SMOKE_ACCOUNTS ?? path.resolve(__dirname, "../.state/smoke-accounts.json");

interface Account {
  role: string;
  email: string;
  password: string;
}

function accounts(): Record<string, Account> {
  const list = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf8")) as Account[];
  return Object.fromEntries(list.map((item) => [item.role, item]));
}

async function shot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: false });
}

const shell = (page: Page) => page.locator(".app-shell");
const mainNav = (page: Page) => page.getByRole("navigation", { name: "Основная навигация" });

/** Signs in through the real form (Russian UI); returns once the shell or a setup/MFA heading is shown. */
async function login(page: Page, email: string, password: string): Promise<"shell" | "setup-password" | "other"> {
  await page.goto("/");
  const form = page.locator("form").filter({ has: page.locator('input[name="password"]') });
  await expect(form.or(shell(page)).first()).toBeVisible({ timeout: 30_000 });
  if (await shell(page).isVisible().catch(() => false)) {
    await page.getByRole("button", { name: "Текущий пользователь" }).click();
    await page.getByRole("button", { name: "Выйти" }).click();
    await expect(form).toBeVisible({ timeout: 30_000 });
  }
  // Без блока «Организация» (VITE_ORGANIZATION задана при сборке) вход идёт в неё.
  const org = form.locator("details.auth-org");
  if (await org.count()) {
    if (!(await org.evaluate((element) => (element as HTMLDetailsElement).open))) await org.locator("summary").click();
    await form.locator('input[name="organization"]').fill(ORG);
  }
  await form.locator('input[name="email"]').fill(email);
  await form.locator('input[name="password"]').fill(password);
  const [response] = await Promise.all([
    page.waitForResponse((r) => /\/api\/v1\/auth\/login$/.test(r.url()) && r.request().method() === "POST"),
    form.locator('button[type="submit"]').click(),
  ]);
  expect(response.status(), `login ${email}: ${await response.text().catch(() => "")}`).toBe(200);
  const setup = page.getByRole("heading", { name: "Смените временный пароль" });
  await expect(shell(page).or(setup).or(page.locator("main h2")).first()).toBeVisible({ timeout: 30_000 });
  if (await shell(page).isVisible().catch(() => false)) return "shell";
  if (await setup.isVisible().catch(() => false)) return "setup-password";
  return "other";
}

async function go(page: Page, label: string): Promise<void> {
  await mainNav(page).getByRole("button", { name: label, exact: true }).click();
}

/** Colour contrast helper: the element's text must not match its own background (invisible label). */
async function legible(page: Page, selector: string): Promise<{ text: string; color: string; background: string }> {
  return page.locator(selector).first().evaluate((element) => {
    const style = getComputedStyle(element);
    return { text: element.textContent?.trim() ?? "", color: style.color, background: style.backgroundColor };
  });
}

test("users page: role filter is legible, roles are plain tags", async ({ page }) => {
  const admin = accounts().ADMINISTRATOR;
  const outcome = await login(page, admin.email, admin.password);
  test.skip(outcome !== "shell", `administrator account needs setup (${outcome}); skipped`);
  await go(page, "Пользователи");
  const all = page.getByRole("group", { name: "Роль", exact: true }).getByRole("button", { pressed: true });
  await expect(all).toHaveCount(1);
  const seg = await legible(page, '.segmented button[aria-pressed="true"]');
  expect(seg.text, "the active role filter has a label").toMatch(/Все/);
  expect(seg.color, "label colour differs from its background").not.toBe(seg.background);
  await expect(page.locator(".ap-role").first()).toBeVisible();
  const tag = await page.locator(".ap-role").first().evaluate((element) => getComputedStyle(element).borderTopWidth);
  expect(tag, "role tag is outlined").not.toBe("0px");
  await shot(page, "01-users");
});

test("teacher: groups page hint and exam participants card from group links", async ({ page }) => {
  const teacher = accounts().TEACHER;
  const outcome = await login(page, teacher.email, teacher.password);
  test.skip(outcome !== "shell", `teacher account needs setup (${outcome}); skipped`);
  await go(page, "Мои группы");
  await expect(page.getByText("Выберите группу, чтобы увидеть её участников.")).toBeVisible();
  await expect(page.getByText(/Нажмите «Участники» у группы/)).toBeVisible();
  await shot(page, "02-teacher-groups");

  await go(page, "Управление экзаменами");
  const openExam = page.locator("main").getByRole("button", { name: /Открыть/ }).first();
  await expect(openExam).toBeVisible();
  await openExam.click();
  const participants = page.getByRole("tab", { name: /Участники/ }).first();
  await expect(participants).toBeVisible();
  await participants.click();
  await expect(page.getByRole("heading", { name: "Группы на экзамене" })).toBeVisible();
  const card = page.locator("section").filter({ has: page.getByRole("heading", { name: "Группы на экзамене" }) });
  await expect(card.locator(".ap-group-tile").first().or(card.getByText(/не назначен ни одной группе/))).toBeVisible();
  await shot(page, "03-exam-participants");
});

test("student: exams screen explains the empty state", async ({ page }) => {
  const student = accounts().STUDENT;
  const outcome = await login(page, student.email, student.password);
  test.skip(outcome !== "shell", `student account needs setup (${outcome}); skipped`);
  await go(page, "Экзамены");
  const list = page.locator("main").getByRole("heading", { name: "Назначенные экзамены" });
  const empty = page.getByText("Назначенных экзаменов пока нет.");
  await expect(list.or(empty).first()).toBeVisible();
  if (await empty.isVisible().catch(() => false)) {
    await expect(page.getByText(/когда преподаватель назначит его вашей группе/)).toBeVisible();
  }
  await shot(page, "04-student-exams");
});

async function adminToken(request: APIRequestContext): Promise<string> {
  const admin = accounts().ADMINISTRATOR;
  const response = await request.post("/api/v1/auth/login", {
    data: { organization_slug: ORG, email: admin.email, password: admin.password },
  });
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as { access_token?: string; mfa_required?: boolean };
  test.skip(!body.access_token, "administrator login needs MFA; the temporary-password check is skipped");
  return body.access_token as string;
}

test("forced password change asks only for the new password", async ({ page, request }) => {
  const token = await adminToken(request);
  const headers = { Authorization: `Bearer ${token}` };
  const email = "smoke.student@univer.edu.kz";
  const found = await request.get(`/api/v1/admin/users?q=${encodeURIComponent(email)}&limit=20`, { headers });
  expect(found.status(), await found.text()).toBe(200);
  const existing = ((await found.json()) as { items: Array<{ id: string; email: string }> }).items.find((item) => item.email === email);
  let temporary: string;
  if (existing) {
    const reset = await request.post(`/api/v1/admin/users/${existing.id}/password-reset`, { headers });
    expect(reset.status(), await reset.text()).toBe(200);
    temporary = ((await reset.json()) as { temporary_password: string }).temporary_password;
  } else {
    temporary = "Smoke-Harbor-Lantern-19!";
    const created = await request.post("/api/v1/admin/users", {
      headers,
      data: { email, full_name: "Smoke Student", password: temporary, role_codes: ["STUDENT"], must_change_password: true },
    });
    expect(created.status(), await created.text()).toBe(201);
  }
  const outcome = await login(page, email, temporary);
  expect(outcome).toBe("setup-password");
  await expect(page.getByLabel("Временный пароль", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Новый пароль", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Повторите новый пароль", { exact: true })).toBeVisible();
  await shot(page, "05-password-change");
  const fresh = `Smoke-New-${Date.now()}-Qz!`;
  await page.getByLabel("Новый пароль", { exact: true }).fill(fresh);
  await page.getByLabel("Повторите новый пароль", { exact: true }).fill(fresh);
  const [changed] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/v1/account/password")),
    page.getByRole("button", { name: "Сменить пароль", exact: true }).click(),
  ]);
  expect(changed.status(), await changed.text().catch(() => "")).toBe(200);
  await expect(page.getByRole("heading", { name: "Смените временный пароль" })).toHaveCount(0);
});

test("session review: removed blocks are gone, events list sits under the player", async ({ page }) => {
  const proctor = accounts().PROCTOR;
  const outcome = await login(page, proctor.email, proctor.password);
  test.skip(outcome !== "shell", `proctor account needs setup (${outcome}); skipped`);
  await go(page, "Разбор сессий");
  const open = page.locator("ul.queue-grid article.queue-item").getByRole("button", { name: "Открыть разбор" }).first();
  // The queue is lazy-loaded: wait for either the first card or the empty message.
  await expect(open.or(page.getByText("По выбранным фильтрам попыток нет.")).first()).toBeVisible({ timeout: 45_000 });
  const anyRow = await open.isVisible().catch(() => false);
  await shot(page, "06-review-queue");
  test.skip(!anyRow, "the review queue is empty on this stand");
  await open.click();
  await expect(page.locator(".review-header h1")).toBeVisible();
  await expect(page.getByText("Индекс доверия")).toHaveCount(0);
  await expect(page.getByText("Автоматическое резюме")).toHaveCount(0);
  await expect(page.getByText("Шкала попытки")).toHaveCount(0);
  await expect(page.getByText("Уверенность ИИ")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /Все события/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Осталось решить|Завершить разбор/ })).toHaveCount(0);
  const events = page.locator(".review-main .event-list-card");
  await expect(events, "events list is in the main column").toBeVisible();
  await shot(page, "07-session-review");
});
