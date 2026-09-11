import { test, expect } from '@playwright/test';
import { uiLogin } from '../helpers/api';

test.describe('Аутентификация и RBAC (ТЗ §4, §22)', () => {
  test('студент входит и видит свои экзамены', async ({ page }) => {
    await uiLogin(page, 'student@example.edu');
    await expect(page).toHaveURL(/\/student/);
    await expect(page.getByRole('heading', { name: /Мои экзамены/ })).toBeVisible();
    await expect(page.getByText('Demo: Архитектура ИС — итоговый тест')).toBeVisible();
  });

  test('неверный пароль — нейтральная ошибка', async ({ page }) => {
    await page.goto('/login');
    await page.getByLabel(/Email/i).fill('student@example.edu');
    await page.getByLabel(/Пароль/).fill('wrong');
    await page.getByRole('button', { name: /Войти/ }).click();
    await expect(page.getByRole('alert')).toContainText(/Неверный логин или пароль/);
  });

  test('студенту недоступна консоль проктора', async ({ page }) => {
    await uiLogin(page, 'student@example.edu');
    await page.goto('/proctor');
    await expect(page.getByRole('alert')).toContainText(/Недостаточно прав/);
  });

  test('security headers', async ({ request }) => {
    const r = await request.get('/api/v1/health');
    expect(r.headers()['x-content-type-options']).toContain('nosniff');
    expect(r.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});
