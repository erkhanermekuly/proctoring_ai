import { request, type APIRequestContext, type Page } from '@playwright/test';

export const DEMO_PASSWORD = 'Demo-Pass-123!';
export const API = (process.env.BASE_URL ?? 'http://localhost:8080') + '/api/v1';
/** Playwright резолвит абсолютные пути относительно origin baseURL, поэтому используем полные URL. */
export const u = (path: string) => `${API}${path}`;

/**
 * API-логин с кэшем на процесс воркера: access-токен живёт 15 минут, а gateway ограничивает входы
 * (auth_zone, 60/мин с одного IP — университетский NAT). Без кэша полный набор тестов из одной машины
 * упирался в этот лимит и падал с 429 на логине, хотя проверяемый код был исправен.
 */
const loginCache = new Map<string, { ctx: APIRequestContext; token: string; at: number }>();
const TOKEN_REUSE_MS = 10 * 60_000;

export async function apiLogin(email: string, password = DEMO_PASSWORD): Promise<{ ctx: APIRequestContext; token: string }> {
  const key = `${email}\u0000${password}`;
  const hit = loginCache.get(key);
  if (hit && Date.now() - hit.at < TOKEN_REUSE_MS) return { ctx: hit.ctx, token: hit.token };
  const ctx = await request.newContext({ baseURL: API, extraHTTPHeaders: { 'X-Requested-With': 'e2e' } });
  const r = await ctx.post(u('/auth/login'), { data: { email, password } });
  if (!r.ok()) throw new Error(`login failed: ${r.status()} ${await r.text()}`);
  const body = await r.json();
  await ctx.dispose();
  const token = body.access_token as string;
  const auth = await request.newContext({ baseURL: API, extraHTTPHeaders: { Authorization: `Bearer ${token}`, 'X-Requested-With': 'e2e' } });
  loginCache.set(key, { ctx: auth, token, at: Date.now() });
  return { ctx: auth, token };
}

export async function uiLogin(page: Page, email: string, password = DEMO_PASSWORD): Promise<void> {
  await page.goto('/login');
  await page.getByLabel(/Email/i).fill(email);
  await page.getByLabel(/Пароль|Password|Құпиясөз/).fill(password);
  await page.getByRole('button', { name: /Войти|Sign in|Кіру/ }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
}

/** Создаёт отдельный экзамен без идентификации и назначает студенту (через API преподавателя). */
export async function prepareExam(opts: { title: string; requireIdentity?: boolean; requireScreen?: boolean; requireFullscreen?: boolean; studentEmail?: string }) {
  const { ctx: teacher } = await apiLogin('teacher@example.edu');
  const bank = await (await teacher.post(u('/questions/banks'), { data: { title: `E2E ${opts.title}` } })).json();
  const q1 = await (await teacher.post(u(`/questions/banks/${bank.id}/questions`), { data: { question_type: 'single_choice', text: 'Столица Казахстана?', options: [{ text: 'Астана', is_correct: true }, { text: 'Алматы' }] } })).json();
  const q2 = await (await teacher.post(u(`/questions/banks/${bank.id}/questions`), { data: { question_type: 'short_text', text: 'Формат времени сервера', config: { accepted_answers: ['UTC'] } } })).json();
  const exam = await (await teacher.post(u('/exams'), { data: { title: opts.title, duration_minutes: 10, require_identity: opts.requireIdentity ?? false, require_screen_share: opts.requireScreen ?? false, require_fullscreen: opts.requireFullscreen ?? false, results_visibility: 'immediately', proctoring_mode: 'HYBRID' } })).json();
  await teacher.post(u(`/exams/${exam.id}/sections`), { data: { title: 'S', questions: [{ question_id: q1.id }, { question_id: q2.id }] } });
  await teacher.post(u(`/exams/${exam.id}/publish`));
  const admin = teacher;
  const users = await (await admin.get(u('/users'), { params: { search: opts.studentEmail ?? 'student@example.edu' } })).json().catch(() => null);
  let studentId: string | null = null;
  if (users && Array.isArray(users.items)) studentId = users.items.find((u: { email: string }) => u.email === (opts.studentEmail ?? 'student@example.edu'))?.id ?? null;
  if (!studentId) {
    const { ctx: student } = await apiLogin(opts.studentEmail ?? 'student@example.edu');
    studentId = (await (await student.get(u('/auth/me'))).json()).user.id;
  }
  await teacher.post(u(`/exams/${exam.id}/assignments`), { data: { user_ids: [studentId] } });
  return { exam, teacher, questions: [q1, q2] };
}
