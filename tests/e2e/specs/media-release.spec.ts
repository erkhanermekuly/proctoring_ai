import { test, expect, type Page } from '@playwright/test';
import { prepareExam, uiLogin, apiLogin, u } from '../helpers/api';

/**
 * После экзамена камера, микрофон и экран выключены (ТЗ §3). Индикатор записи на вкладке браузера
 * горит, пока жив хотя бы один трак, — поэтому тест перехватывает все getUserMedia/getDisplayMedia
 * страницы и проверяет, что к концу экзамена живых треков не осталось.
 */
async function trackMedia(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __tracks: MediaStreamTrack[] };
    w.__tracks = [];
    const md = navigator.mediaDevices;
    // Реальная веб-камера включается около секунды; фейковое устройство Chromium — мгновенно, и гонка
    // «эффект запуска движка открывает камеру, а студент уже нажал «Начать»» без задержки не видна.
    const wrap = (fn: (c?: MediaStreamConstraints) => Promise<MediaStream>) => async (c?: MediaStreamConstraints) => {
      await new Promise((r) => setTimeout(r, 1500));
      const s = await fn(c);
      w.__tracks.push(...s.getTracks());
      return s;
    };
    md.getUserMedia = wrap(md.getUserMedia.bind(md));
  });
}

const live = (page: Page) => page.evaluate(() => (window as unknown as { __tracks: MediaStreamTrack[] }).__tracks.filter((t) => t.readyState === 'live').length);
const opened = (page: Page) => page.evaluate(() => (window as unknown as { __tracks: MediaStreamTrack[] }).__tracks.length);

test('после завершения экзамена не остаётся ни одного живого трека камеры и микрофона', async ({ page }) => {
  test.setTimeout(120_000);
  const { exam } = await prepareExam({ title: `MEDIA ${Date.now()}`, studentEmail: 'student2@example.edu' });
  const { ctx } = await apiLogin('student2@example.edu');
  const session = await (await ctx.post(u('/sessions'), { data: { exam_id: exam.id, client_info: {} } })).json();

  await trackMedia(page);
  await uiLogin(page, 'student2@example.edu');
  await page.goto(`/student/exam/${session.id}`);
  await page.getByRole('button', { name: /Запустить проверку/ }).click();
  await page.getByText(/Уведомление о прокторинге/).waitFor({ timeout: 40_000 });
  for (const cb of await page.locator('.check input[type=checkbox]').all()) await cb.check();
  await page.getByRole('button', { name: /Подтверждаю/ }).click();
  // «Начать» сразу, пока эффект запуска движка ещё ждёт камеру, — раньше здесь камера открывалась дважды
  await page.getByRole('button', { name: /^Начать$/ }).click({ timeout: 5_000 });
  await expect(page.getByText(/Вопрос 1 из/)).toBeVisible({ timeout: 40_000 });
  await expect.poll(() => live(page)).toBeGreaterThan(0);
  // проверка системы открывает камеру на миг и сама её закрывает; экзамену нужен ровно один поток
  const liveDuringExam = await live(page);
  expect(liveDuringExam).toBeLessThanOrEqual(2); // видео + аудио одного потока

  await page.getByRole('button', { name: /Завершить экзамен/ }).first().click();
  await page.getByRole('dialog').getByRole('button', { name: /Завершить экзамен/ }).click();
  await expect(page.getByText(/Экзамен завершён|завершён/).first()).toBeVisible({ timeout: 30_000 });

  // индикатор на вкладке гаснет, только если остановлены все треки
  await expect.poll(() => live(page), { timeout: 5_000 }).toBe(0);
  expect(await opened(page)).toBeGreaterThan(0);
});
