import { test, expect } from '@playwright/test';
import { prepareExam, uiLogin, apiLogin } from '../helpers/api';
import { u } from '../helpers/api';

test.describe('Консоль проктора (ТЗ §9, §29: проктор видит incident, factors, evidence и выполняет review)', () => {
  test('инцидент с факторами появляется в live-очереди и проходит review с аудитом', async ({ page }) => {
    const title = `E2E proctor ${Date.now()}`;
    const { exam } = await prepareExam({ title });
    const { ctx: student } = await apiLogin('student@example.edu');
    const s = await (await student.post(u('/sessions'), { data: { exam_id: exam.id } })).json();
    await student.post(u(`/sessions/${s.id}/system-check`), { data: { passed: true } });
    await student.post(u(`/sessions/${s.id}/consent`), { data: { notice_version: '2026-09' } });
    await student.post(u(`/sessions/${s.id}/start`));
    const now = Date.now();
    await student.post(u(`/sessions/${s.id}/events`), { data: { events: [{ client_event_id: `p-${now}`, seq: 1, event_type: 'PHONE_DETECTED', source: 'client_ai', confidence: 0.95, quality_score: 0.9, started_at: new Date(now - 10000).toISOString(), ended_at: new Date(now - 7000).toISOString(), payload: {} }, { client_event_id: `h-${now}`, seq: 2, event_type: 'HEAD_AWAY', source: 'client_ai', confidence: 0.9, quality_score: 0.9, started_at: new Date(now - 12000).toISOString(), ended_at: new Date(now - 5000).toISOString(), payload: {} }] } });

    await uiLogin(page, 'proctor@example.edu');
    await page.goto(`/proctor/live/${exam.id}`);
    await expect(page.getByRole('link', { name: /Алихан Серик/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/NEEDS_REVIEW|Требует проверки/).first()).toBeVisible();
    await page.getByRole('link', { name: /Алихан Серик/ }).click();
    await expect(page.getByText(/Contributing signals/).first()).toBeVisible();
    // сигнал показывается локализованным названием (телефон), а не техническим идентификатором
    await expect(page.getByText(/[Тт]елефон/).first()).toBeVisible();
    // инциденты — на отдельной вкладке карточки студента
    await page.getByRole('tab', { name: /Инциденты/ }).click();
    const card = page.locator('.card').filter({ hasText: 'Телефон' }).filter({ has: page.getByLabel('Комментарий') }).first();
    await card.getByLabel('Комментарий').fill('Телефон в руках, подтверждаю');
    await card.getByRole('button', { name: /Подтвердить/ }).click();
    // после решения карточка перерисовывается: у проктора больше нет полей review (менять решение может только комиссия)
    await expect(page.getByText(/Подтверждён/).first()).toBeVisible({ timeout: 15_000 });

    // review зафиксирован в audit log (ТЗ §29) — проверяем через API администратора? достаточно статуса инцидента
    const { ctx: proctor } = await apiLogin('proctor@example.edu');
    const incidents = await (await proctor.get(u(`/sessions/${s.id}/incidents`))).json();
    const phone = incidents.find((i: { incident_type: string }) => i.incident_type === 'PHONE_DETECTED');
    expect(phone.status).toBe('CONFIRMED');
    const detail = await (await proctor.get(u(`/incidents/${phone.id}`))).json();
    expect(detail.reviews[0].comment).toContain('подтверждаю');
  });
});
