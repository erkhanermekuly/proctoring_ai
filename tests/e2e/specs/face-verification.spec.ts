/**
 * Сверка лица на настоящих лицах (ТЗ §12) — opt-in, как скриншоты: фотографии людей в репозиторий
 * не кладутся. Нужен каталог FACES_DIR с файлами:
 *   cam.y4m   — видео для камеры (человек A), см. docs/operations/face-verification.md
 *   same.jpg  — другое фото того же человека A (эталон «свой»)
 *   other.jpg — фото другого человека (эталон «чужой»)
 * Запуск (браузер получает видео вместо камеры):
 *   docker run --rm --network host -v "$PWD/tests/e2e:/e2e" -v "$FACES_DIR:/faces" -w /e2e -e FACES_DIR=/faces \
 *     mcr.microsoft.com/playwright:v1.47.2-jammy npx playwright test face-verification
 * Эталон ставится через интерфейс администратора (проверяет и панель эталонного фото) и удаляется в конце.
 */
import { test, expect, chromium, type Page } from '@playwright/test';
import { prepareExam, uiLogin, apiLogin, u } from '../helpers/api';

const FACES = process.env.FACES_DIR;
const STUDENT = 'student3@example.edu';
const STUDENT_NAME = /Ерлан Тлеубаев/;

test.skip(!FACES, 'задайте FACES_DIR с cam.y4m, same.jpg и other.jpg');

async function openStudentCard(page: Page) {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Администратор', exact: true }).click();
  await page.waitForURL('**/admin**');
  await page.goto('/admin/users');
  await page.getByLabel(/Поиск/).first().fill(STUDENT);
  await page.getByRole('button', { name: STUDENT_NAME }).first().click();
}

async function setReference(page: Page, photo: string) {
  await openStudentCard(page);
  await page.locator('.reference-photo input[type=file]').setInputFiles(photo);
  await expect(page.locator('.reference-photo').getByText('Загружено')).toBeVisible();
}

async function faceVerify(title: string) {
  const { exam } = await prepareExam({ title, requireIdentity: true, studentEmail: STUDENT });
  const { ctx: student } = await apiLogin(STUDENT);
  const session = await (await student.post(u('/sessions'), { data: { exam_id: exam.id, client_info: {} } })).json();
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${FACES}/cam.y4m`] });
  try {
    const ctx = await browser.newContext({ baseURL: process.env.BASE_URL ?? 'http://localhost:8080', locale: 'ru-RU', permissions: ['camera', 'microphone'], ignoreHTTPSErrors: true });
    const page = await ctx.newPage();
    const logs: string[] = [];
    page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
    try {
      await uiLogin(page, STUDENT);
      await page.goto(`/student/exam/${session.id}`);
      await page.getByRole('button', { name: /Запустить проверку/ }).click();
      await page.getByText(/Уведомление о прокторинге/).waitFor({ timeout: 40_000 });
      for (const cb of await page.locator('.check input[type=checkbox]').all()) await cb.check();
      await page.getByRole('button', { name: /Подтверждаю/ }).click();
      // порядок OpenProctorAI (ADR-022): сначала liveness (моргание/движение), затем сверка с эталоном;
      // кнопка «Проверить» появляется, когда модели face-api загружены. До 4 попыток — liveness может не пройти с первого раза
      const { ctx: proctor } = await apiLogin('proctor@example.edu');
      const listChecks = async () => (await (await proctor.get(u(`/sessions/${session.id}/identity`))).json()) as { check_type: string }[];
      for (let attempt = 0; attempt < 4; attempt++) {
        const before = (await listChecks()).length;
        await page.getByRole('button', { name: /^Проверить$/ }).click({ timeout: 90_000 });
        // ждём новую запись проверки на сервере (плашка прошлой попытки на экране остаётся)
        await expect.poll(async () => (await listChecks()).length, { timeout: 60_000 }).toBeGreaterThan(before);
        if ((await listChecks()).some((c) => c.check_type === 'face_verify')) break;
      }
    } catch (e) {
      // браузер студента отдельный и в trace теста не попадает — сохраняем его экран и консоль
      const shot = test.info().outputPath('student.png');
      await page.screenshot({ path: shot, fullPage: true });
      await test.info().attach('student-screen', { path: shot, contentType: 'image/png' });
      await test.info().attach('student-console', { body: logs.join('\n'), contentType: 'text/plain' });
      throw e;
    }
  } finally {
    await browser.close();
  }
  const { ctx: proctor } = await apiLogin('proctor@example.edu');
  const checks = (await (await proctor.get(u(`/sessions/${session.id}/identity`))).json()) as { check_type: string; result: string; confidence: number | null }[];
  return checks.find((c) => c.check_type === 'face_verify')!;
}

test('тот же человек проходит сверку, другой — нет', async ({ page }) => {
  test.setTimeout(240_000);
  try {
    await setReference(page, `${FACES}/same.jpg`);
    const same = await faceVerify(`FV same ${Date.now()}`);
    // confidence = 1 − расстояние дескрипторов face-api; порог 0.4 ⇔ расстояние < 0.6, как в OpenProctorAI (ADR-022)
    expect(same.result).toBe('passed');
    expect(same.confidence!).toBeGreaterThanOrEqual(0.4);

    await setReference(page, `${FACES}/other.jpg`);
    const other = await faceVerify(`FV other ${Date.now()}`);
    expect(other.result).toBe('failed');
    expect(other.confidence!).toBeLessThan(0.4);
  } finally {
    // демо-учётка не должна остаться с чужим фото в качестве эталона
    await openStudentCard(page);
    const del = page.locator('.reference-photo').getByRole('button', { name: /Удалить фото/ });
    if (await del.count()) {
      await del.click();
      // окно подтверждения вложено в карточку: жмём кнопку подтверждения, а не исходную
      await page.locator('button.btn--danger', { hasText: 'Удалить фото' }).click();
      await expect(page.locator('.reference-photo').getByText('Не загружено')).toBeVisible();
    }
  }
});
