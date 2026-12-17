import fs from "node:fs";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { buildXlsx, type SheetCell } from "../../../apps/web/src/lib/xlsx";

/**
 * Teacher's students end to end on a live stand: the teacher creates a group, imports students
 * from a real Excel file, sees the added students with their one-time passwords right away and
 * prints access cards; a student signs in with the one-time password and sets their own one;
 * the teacher issues a new password to a student who lost theirs.
 *
 * Needs a TEACHER account in SMOKE_ACCOUNTS and writes data (a new group and two students), so
 * run it against a throwaway stand, not the demo stand:
 *
 *   SMOKE_BASE_URL=http://127.0.0.1:5480 SMOKE_ORG=<slug> SMOKE_ACCOUNTS=<file> \
 *     npx playwright test -c playwright.smoke.config.ts teacher-students
 */

const ORG = process.env.SMOKE_ORG ?? "university";
const SHOTS = path.resolve(__dirname, "../artifacts/smoke");
const ACCOUNTS_FILE = process.env.SMOKE_ACCOUNTS ?? path.resolve(__dirname, "../.state/smoke-accounts.json");
const RUN = Date.now().toString(36);
const NEW_PASSWORD = `Smoke-${RUN}-Passw0rd!`;

function teacher(): { email: string; password: string } {
  const list = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf8")) as { role: string; email: string; password: string }[];
  const account = list.find((item) => item.role === "TEACHER");
  if (!account) throw new Error(`no TEACHER account in ${ACCOUNTS_FILE}`);
  return account;
}

async function shot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: false });
}

async function signIn(page: Page, email: string, password: string): Promise<number> {
  await page.goto("/");
  const form = page.locator("form").filter({ has: page.locator('input[name="password"]') });
  await expect(form).toBeVisible({ timeout: 30_000 });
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
  return response.status();
}

/** A filled-in import file: the template's header row (label + key) and two students. */
async function studentsWorkbook(rows: { email: string; name: string }[]): Promise<Buffer> {
  const header: SheetCell[] = [
    { value: "Электронная почта\nemail", style: "header" },
    { value: "ФИО\nfull_name", style: "header" },
  ];
  const body = rows.map((row): SheetCell[] => [
    { value: row.email, style: "cell" },
    { value: row.name, style: "cell" },
  ]);
  return Buffer.from(await buildXlsx([{ name: "Студенты", rows: [header, ...body], widths: [34, 36] }]).arrayBuffer());
}

test("teacher imports students from Excel, a student signs in with the one-time password", async ({ browser }, testInfo) => {
  const account = teacher();
  const group = `Смоук-${RUN}`;
  const students = [
    { email: `anna.${RUN}@stud.example.edu`, name: "Анна Смоукова" },
    { email: `boris.${RUN}@stud.example.edu`, name: "Борис Смоуков" },
  ];

  const teacherPage = await browser.newPage({ locale: "ru-RU" });
  expect(await signIn(teacherPage, account.email, account.password)).toBe(200);
  await expect(teacherPage.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
  await teacherPage.getByRole("navigation", { name: "Основная навигация" }).getByRole("button", { name: "Мои группы", exact: true }).click();
  await teacherPage.getByLabel("Название группы").fill(group);
  await teacherPage.getByRole("button", { name: "Создать группу" }).click();
  await teacherPage.getByRole("button", { name: `Участники группы ${group}` }).click();

  // Импорт из настоящего .xlsx: без предварительной проверки, студенты сразу в системе.
  const file = testInfo.outputPath("students.xlsx");
  fs.writeFileSync(file, await studentsWorkbook(students));
  await teacherPage.locator("summary", { hasText: "Импорт студентов из Excel" }).click();
  const importer = teacherPage.locator(".group-import");
  await importer.locator('input[type="file"]').setInputFiles(file);
  await importer.getByRole("button", { name: "Импортировать" }).click();
  const added = importer.locator(".imported-students");
  await expect(added.getByRole("heading", { name: "Добавлены в систему: 2" })).toBeVisible();
  const passwords: Record<string, string> = {};
  for (const student of students) {
    const row = added.locator("li").filter({ hasText: student.email });
    await expect(row).toContainText(student.name);
    await expect(row).toContainText("Новый");
    passwords[student.email] = (await row.locator("code").innerText()).trim();
    expect(passwords[student.email]).toMatch(/^[\w]{4}(-[\w]{4}){3}$/);
  }
  await added.scrollIntoViewIfNeeded();
  await shot(teacherPage, "teacher-import-result");

  // Карточки доступа: печатная форма с логином и паролем каждого студента.
  await teacherPage.evaluate(() => {
    window.print = () => undefined;
  });
  await importer.getByRole("button", { name: "Распечатать карточки (2)" }).click();
  const sheet = teacherPage.locator(".access-cards-sheet");
  await expect(sheet.locator(".access-card")).toHaveCount(2);
  for (const student of students) await expect(sheet).toContainText(passwords[student.email]);
  await teacherPage.emulateMedia({ media: "print" });
  await shot(teacherPage, "teacher-access-cards");
  await teacherPage.emulateMedia({ media: "screen" });
  await teacherPage.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  await expect(sheet).toHaveCount(0);

  // Студент входит с одноразовым паролем и сам задаёт новый.
  const studentContext = await browser.newContext({ locale: "ru-RU", baseURL: testInfo.project.use.baseURL, ignoreHTTPSErrors: true });
  const studentPage = await studentContext.newPage();
  const anna = students[0];
  expect(await signIn(studentPage, anna.email, passwords[anna.email])).toBe(200);
  await expect(studentPage.getByRole("heading", { name: "Смените временный пароль" })).toBeVisible({ timeout: 30_000 });
  await expect(studentPage.getByLabel("Текущий пароль")).toHaveCount(0);
  await studentPage.getByLabel("Новый пароль", { exact: true }).fill(NEW_PASSWORD);
  await studentPage.getByLabel("Повторите новый пароль", { exact: true }).fill(NEW_PASSWORD);
  await studentPage.getByRole("button", { name: "Сменить пароль" }).click();
  await expect(studentPage.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
  await shot(studentPage, "student-after-password-change");
  // Одноразовый пароль больше не действует, новый — действует.
  await studentContext.clearCookies();
  expect(await signIn(studentPage, anna.email, passwords[anna.email])).toBe(401);
  expect(await signIn(studentPage, anna.email, NEW_PASSWORD)).toBe(200);

  // Борис потерял пароль: преподаватель выдаёт новый, прежний перестаёт действовать.
  await teacherPage.reload();
  await teacherPage.getByRole("navigation", { name: "Основная навигация" }).getByRole("button", { name: "Мои группы", exact: true }).click();
  await teacherPage.getByRole("button", { name: `Участники группы ${group}` }).click();
  const boris = students[1];
  const borisRow = teacherPage.locator(".ap-member-list li").filter({ hasText: boris.email });
  await expect(borisRow).toContainText("Ещё не сменил выданный пароль");
  await expect(teacherPage.locator(".ap-member-list li").filter({ hasText: anna.email })).not.toContainText("Ещё не сменил");
  await borisRow.getByRole("button", { name: "Новый пароль" }).click();
  await teacherPage.getByRole("button", { name: "Выдать пароль" }).click();
  const dialog = teacherPage.locator("dialog[open]");
  const reissued = (await dialog.locator(".temporary-password").innerText()).trim();
  expect(reissued).not.toBe(passwords[boris.email]);
  await expect(dialog).toContainText("Пароль действует до");
  await shot(teacherPage, "teacher-new-password");
  await dialog.getByRole("button", { name: "Готово" }).click();
  await studentContext.clearCookies();
  expect(await signIn(studentPage, boris.email, passwords[boris.email])).toBe(401);
  expect(await signIn(studentPage, boris.email, reissued)).toBe(200);
  await expect(studentPage.getByRole("heading", { name: "Смените временный пароль" })).toBeVisible({ timeout: 30_000 });

  await studentContext.close();
  await teacherPage.close();
});
