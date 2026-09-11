import { test, expect } from '@playwright/test';
import { prepareExam, uiLogin, apiLogin, u } from '../helpers/api';

/**
 * Live-наблюдение (ТЗ §6, §9; ADR-021): проктор в своём браузере видит камеру студента,
 * а студент видит превью себя и индикатор «идёт наблюдение». Два отдельных контекста браузера —
 * как два разных устройства.
 */
test('проктор смотрит камеру студента, студент видит индикатор наблюдения', async ({ browser }) => {
  test.setTimeout(150_000);
  const title = `LIVE ${Date.now()}`;
  const { exam } = await prepareExam({ title, studentEmail: 'student2@example.edu' });
  const { ctx: student } = await apiLogin('student2@example.edu');
  const session = await (await student.post(u('/sessions'), { data: { exam_id: exam.id, client_info: {} } })).json();

  // студент: камера (фейковое устройство Chromium), экзамен начат
  const studentCtx = await browser.newContext({ permissions: ['camera', 'microphone'], locale: 'ru-RU' });
  const sp = await studentCtx.newPage();
  await uiLogin(sp, 'student2@example.edu');
  await sp.goto(`/student/exam/${session.id}`);
  await sp.getByRole('button', { name: /Запустить проверку/ }).click();
  await sp.getByText(/Уведомление о прокторинге/).waitFor({ timeout: 40_000 });
  for (const cb of await sp.locator('.check input[type=checkbox]').all()) await cb.check();
  await sp.getByRole('button', { name: /Подтверждаю/ }).click();
  await sp.getByRole('button', { name: /^Начать$/ }).click();
  await expect(sp.getByText(/Вопрос 1 из/)).toBeVisible({ timeout: 40_000 });

  // студент видит себя внизу экрана
  const selfVideo = sp.locator('.self-view__video');
  await expect(selfVideo).toBeVisible();
  await expect.poll(() => selfVideo.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(sp.locator('.self-view__live')).toHaveCount(0);

  // проктор — в другом «устройстве»
  const proctorCtx = await browser.newContext({ locale: 'ru-RU' });
  const pp = await proctorCtx.newPage();
  await uiLogin(pp, 'proctor@example.edu');
  await pp.goto(`/proctor/live/${exam.id}`);
  await pp.getByRole('button', { name: /Смотреть трансляцию: Мария Иванова/ }).click();
  const dialog = pp.getByRole('dialog');
  await expect(dialog.getByText(/Прямая трансляция/)).toBeVisible({ timeout: 30_000 });
  const liveVideo = dialog.locator('.live-pane--camera video');
  await expect.poll(() => liveVideo.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 20_000 }).toBeGreaterThan(0);

  // скрытого наблюдения нет: студент видит, кто смотрит
  await expect(sp.locator('.self-view__live')).toContainText('Наблюдает: Дмитрий Ким', { timeout: 10_000 });
  await sp.screenshot({ path: 'test-results/live-student.png' });
  await pp.screenshot({ path: 'test-results/live-proctor.png' });

  // проктор закрыл просмотр — индикатор у студента гаснет
  await dialog.getByRole('button', { name: /Остановить просмотр/ }).click();
  await expect(sp.locator('.self-view__live')).toHaveCount(0, { timeout: 10_000 });

  // запись начала просмотра в аудит проверяет apps/api/tests/test_live_relay.py
  await studentCtx.close();
  await proctorCtx.close();
});

/**
 * Сеть без прямого пути (разные подсети, UDP закрыт, TURN не настроен): P2P не поднимается,
 * и просмотр сам переходит на кадры через сервер — проктор всё равно видит студента.
 * Закрытую сеть имитирует браузер проктора: ему разрешены только relay-кандидаты, а TURN нет.
 */
test('без прямого соединения проктор видит кадры через сервер', async ({ browser }) => {
  test.setTimeout(150_000);
  const { exam } = await prepareExam({ title: `LIVE-FB ${Date.now()}`, studentEmail: 'student3@example.edu' });
  const { ctx: student } = await apiLogin('student3@example.edu');
  const session = await (await student.post(u('/sessions'), { data: { exam_id: exam.id, client_info: {} } })).json();

  const studentCtx = await browser.newContext({ permissions: ['camera', 'microphone'], locale: 'ru-RU' });
  const sp = await studentCtx.newPage();
  await uiLogin(sp, 'student3@example.edu');
  await sp.goto(`/student/exam/${session.id}`);
  await sp.getByRole('button', { name: /Запустить проверку/ }).click();
  await sp.getByText(/Уведомление о прокторинге/).waitFor({ timeout: 40_000 });
  for (const cb of await sp.locator('.check input[type=checkbox]').all()) await cb.check();
  await sp.getByRole('button', { name: /Подтверждаю/ }).click();
  await sp.getByRole('button', { name: /^Начать$/ }).click();
  await expect(sp.getByText(/Вопрос 1 из/)).toBeVisible({ timeout: 40_000 });

  const proctorCtx = await browser.newContext({ locale: 'ru-RU' });
  const pp = await proctorCtx.newPage();
  await pp.addInitScript(() => {
    const Real = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Real {
      constructor(config?: RTCConfiguration) {
        super({ ...config, iceServers: [], iceTransportPolicy: 'relay' });
      }
    } as typeof RTCPeerConnection;
  });
  await uiLogin(pp, 'proctor@example.edu');
  await pp.goto(`/proctor/live/${exam.id}`);
  await pp.getByRole('button', { name: /Смотреть трансляцию: Ерлан Тлеубаев/ }).click();
  const dialog = pp.getByRole('dialog');
  await expect(dialog.getByText(/Кадры через сервер/)).toBeVisible({ timeout: 40_000 });
  const frame = dialog.locator('.live-pane--camera img');
  await expect(frame).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => frame.evaluate((img: HTMLImageElement) => img.naturalWidth), { timeout: 10_000 }).toBeGreaterThan(0);
  await expect(sp.locator('.self-view__live')).toContainText('Наблюдает: Дмитрий Ким');
  await pp.screenshot({ path: 'test-results/live-proctor-frames.png' });

  await dialog.getByRole('button', { name: /Остановить просмотр/ }).click();
  await expect(sp.locator('.self-view__live')).toHaveCount(0, { timeout: 10_000 });
  await studentCtx.close();
  await proctorCtx.close();
});
