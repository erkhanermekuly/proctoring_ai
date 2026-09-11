/**
 * Снимки интерфейса для документации и ревью дизайна (светлая и тёмная темы).
 * Запускается только при заданном SHOT_DIR, чтобы не мешать обычному прогону e2e:
 *
 *   docker run --rm --network host -v "$PWD:/work" -v "$PWD/docs/screenshots:/shots" \
 *     -w /work/tests/e2e -e BASE_URL=http://localhost:8080 -e HOME=/tmp -e SHOT_DIR=/shots \
 *     mcr.microsoft.com/playwright:v1.47.2-jammy npx playwright test specs/screenshots.spec.ts
 */
import { test } from '@playwright/test';
import { uiLogin, apiLogin, prepareExam, u } from '../helpers/api';

const OUT = process.env.SHOT_DIR ?? '';

test.use({ viewport: { width: 1440, height: 950 } });

async function shot(page: import('@playwright/test').Page, name: string, theme: 'light' | 'dark' = 'light') {
  await page.evaluate((t) => localStorage.setItem('proctoring.theme', t), theme);
  await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/${name}-${theme}.png`, fullPage: false });
}

test('скриншоты интерфейса', async ({ page }) => {
  test.skip(!OUT, 'Задайте SHOT_DIR, чтобы снять скриншоты');
  // 1. Вход
  await page.goto('/login');
  await page.waitForTimeout(500);
  await shot(page, '01-login', 'light');
  await shot(page, '01-login', 'dark');

  // 2. Список экзаменов студента
  await uiLogin(page, 'student@example.edu');
  await page.waitForTimeout(700);
  await shot(page, '02-student-exams', 'light');
  await shot(page, '02-student-exams', 'dark');

  // 3. Экзамен: подготовка и плеер
  const title = `Скриншот ${Date.now()}`;
  const { exam } = await prepareExam({ title });
  const { ctx: student } = await apiLogin('student@example.edu');
  const s = await (await student.post(u('/sessions'), { data: { exam_id: exam.id } })).json();
  await page.goto(`/student/exam/${s.id}`);
  await page.waitForTimeout(600);
  await shot(page, '03-system-check', 'light');
  await page.getByRole('button', { name: /Запустить проверку/ }).click();
  await page.getByText(/Уведомление о прокторинге/).waitFor({ timeout: 30000 });
  await page.waitForTimeout(400);
  await shot(page, '04-consent', 'light');
  for (const cb of await page.locator('.check input[type=checkbox]').all()) await cb.check();
  await page.getByRole('button', { name: /Подтверждаю/ }).click();
  await page.waitForTimeout(400);
  await shot(page, '05-start', 'light');
  await page.getByRole('button', { name: /^Начать$/ }).click();
  await page.getByText(/Вопрос 1 из/).waitFor({ timeout: 30000 });
  await page.getByLabel('Астана').check();
  await page.waitForTimeout(1200);
  await shot(page, '06-exam-player', 'light');
  await shot(page, '06-exam-player', 'dark');

  // 4. Консоль проктора
  const ctx2 = await page.context().browser()!.newContext({ viewport: { width: 1440, height: 950 } });
  const p2 = await ctx2.newPage();
  await uiLogin(p2, 'proctor@example.edu');
  await p2.waitForTimeout(700);
  await shot(p2, '07-proctor-dashboard', 'light');
  await p2.goto(`/proctor/live/${exam.id}`);
  await p2.waitForTimeout(1200);
  await shot(p2, '08-proctor-live', 'light');
  await shot(p2, '08-proctor-live', 'dark');

  // 5. Преподаватель
  const ctx3 = await page.context().browser()!.newContext({ viewport: { width: 1440, height: 950 } });
  const p3 = await ctx3.newPage();
  await uiLogin(p3, 'teacher@example.edu');
  await p3.waitForTimeout(900);
  await shot(p3, '09-teacher-exams', 'light');
  await p3.goto('/teacher/grading');
  await p3.waitForTimeout(900);
  await shot(p3, '10-teacher-grading', 'light');

  // 6. Администратор + командная палитра
  const ctx4 = await page.context().browser()!.newContext({ viewport: { width: 1440, height: 950 } });
  const p4 = await ctx4.newPage();
  await uiLogin(p4, 'committee@example.edu');
  await p4.waitForTimeout(900);
  await shot(p4, '11-committee', 'light');
  await p4.keyboard.press('Control+k');
  await p4.waitForTimeout(500);
  await shot(p4, '12-command-palette', 'dark');
});
