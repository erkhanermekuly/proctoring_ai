import { test, expect } from '@playwright/test';
import { prepareExam, uiLogin, apiLogin } from '../helpers/api';
import { u } from '../helpers/api';

test.describe('Полный цикл экзамена (ТЗ §29: system check → exam → events → reconnect → finish)', () => {
  test('студент проходит экзамен без потери ответов, события и reconnect', async ({ page, context }) => {
    const title = `E2E flow ${Date.now()}`;
    const { exam } = await prepareExam({ title });
    await uiLogin(page, 'student@example.edu');
    await page.getByText(title).first().waitFor();
    const card = page.locator('.card', { hasText: title });
    await card.getByRole('button', { name: /Начать экзамен/ }).click();
    await expect(page).toHaveURL(/\/student\/exam\//);

    // system check
    await page.getByRole('button', { name: /Запустить проверку/ }).click();
    await expect(page.getByText(/Уведомление о прокторинге/)).toBeVisible({ timeout: 30_000 });
    // consent
    for (const cb of await page.locator('.check input[type=checkbox]').all()) await cb.check();
    await page.getByRole('button', { name: /Подтверждаю/ }).click();
    // start
    await page.getByRole('button', { name: /^Начать$/ }).click();
    await expect(page.getByText(/Вопрос 1 из 2/)).toBeVisible({ timeout: 30_000 });
    const sessionId = page.url().split('/').pop()!;

    // ответы + autosave
    await page.getByLabel('Астана').check();
    await expect(page.getByText(/Сохранено/)).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: /Следующий/ }).click();
    await page.getByRole('textbox').fill('UTC');

    // потеря сети: ответы копятся локально, затем синхронизируются (ТЗ §23)
    await context.setOffline(true);
    await page.getByRole('textbox').fill('utc');
    await expect(page.getByText(/Ожидает синхронизации|Нет связи/)).toBeVisible({ timeout: 15_000 });
    await context.setOffline(false);
    await expect(page.getByText(/^Сохранено$/)).toBeVisible({ timeout: 30_000 });

    // события через API (как их отправил бы client-ai): tab hidden + confirmed phone
    const { ctx: student } = await apiLogin('student@example.edu');
    const now = Date.now();
    const ev = (type: string, offset: number, dur: number, seq: number, source = 'client_ai') => ({ client_event_id: `${now}-${seq}`, seq, event_type: type, source, confidence: 0.95, quality_score: 0.9, started_at: new Date(now - offset * 1000).toISOString(), ended_at: new Date(now - offset * 1000 + dur * 1000).toISOString(), payload: {} });
    const r = await student.post(u(`/sessions/${sessionId}/events`), { data: { events: [ev('TAB_HIDDEN', 30, 4, 1, 'client_browser'), ev('PHONE_DETECTED', 20, 3, 2)] } });
    expect(r.ok()).toBeTruthy();
    const body = await r.json();
    expect(body.acked_event_seq).toBe(2);
    expect(body.incidents_created).toBeGreaterThanOrEqual(1);

    // завершение с подтверждением
    await page.getByRole('button', { name: /Завершить экзамен/ }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: /Завершить экзамен/ }).click();
    await expect(page.getByText(/Экзамен завершён/)).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: /К результатам/ }).click();
    await expect(page.getByText('100%')).toBeVisible();

    // ответы сохранены с версиями на сервере
    const answers = await (await student.get(u(`/sessions/${sessionId}/answers`))).json();
    expect(answers).toHaveLength(2);
    expect(answers.every((a: { version: number }) => a.version >= 1)).toBeTruthy();
    const results = await (await student.get(u(`/sessions/${sessionId}/results`))).json();
    expect(results.score).toBe(2);
    expect(results.annulled).toBe(false);
    expect(results.verdict).toBeUndefined(); // AI-вердикт студенту не раскрывается (ADR-022)

    // AI-вердикт OpenProctorAI у преподавателя (ADR-022). Кроме двух событий выше локальный ИИ мог сам прислать
    // нарушения (фейковая камера Chromium — без лица), поэтому вердикт сверяется с формулой ExamAnalyzer по ai_summary.
    const { ctx: teacher } = await apiLogin('teacher@example.edu');
    const staffView = await (await teacher.get(u(`/sessions/${sessionId}`))).json();
    const s = staffView.ai_summary;
    expect(s.type_counts.PHONE_DETECTED).toBeGreaterThanOrEqual(1);
    expect(s.type_counts.TAB_HIDDEN).toBeGreaterThanOrEqual(1);
    expect(s.total_severity).toBeGreaterThanOrEqual(6); // TAB_HIDDEN (2) + PHONE_DETECTED (4)
    const effective = s.total_severity > 0 ? s.total_severity : s.total_violations * 2;
    expect(staffView.verdict).toBe(effective <= 5 ? 'suspicious' : effective <= 10 ? 'warning' : 'violation');
    // решение человека: «Засчитать» с причиной; пересчёт его не затирает
    const ov = await teacher.patch(u(`/sessions/${sessionId}/verdict-override`), { data: { action: 'passed', reason: 'E2E: ложное срабатывание' } });
    expect(ov.ok()).toBeTruthy();
    expect((await ov.json()).verdict_override).toBe('passed');
    void exam;
  });
});
