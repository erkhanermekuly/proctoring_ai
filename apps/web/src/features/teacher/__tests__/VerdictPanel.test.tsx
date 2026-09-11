import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { registerBundle } from '@/shared/i18n';
import { useAuth } from '@/app/auth/store';
import { ToastProvider } from '@/shared/ui/Toast';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';
import { VerdictBadge, VerdictPanel, verdictView } from '../verdict';

vi.mock('@/shared/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/shared/api/client')>('@/shared/api/client');
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() } };
});
import { api } from '@/shared/api/client';

registerBundle('teacher', { ru, kk, en });

const base = { verdict: 'violation' as const, verdict_override: null, override_reason: null, override_at: null, ai_summary: { total_violations: 4, total_severity: 14, type_counts: { PHONE_DETECTED: 3, GAZE_AWAY: 1 }, score_percent: 80, pass_mark: 70 } };

describe('AI-вердикт OpenProctorAI и решение человека (ADR-022)', () => {
  beforeEach(() => {
    vi.mocked(api.patch).mockReset();
    useAuth.setState({ me: { permissions: ['results:grade'], roles: ['teacher'] } as never, status: 'authenticated' });
  });

  it('подписи как verdictToLabel OpenProctorAI; решение человека важнее авто-вердикта', () => {
    expect(verdictView({ verdict: 'violation', verdict_override: null })).toEqual({ key: 'violation', tone: 'danger' });
    expect(verdictView({ verdict: 'warning', verdict_override: null }).key).toBe('suspicious');
    expect(verdictView({ verdict: 'passed', verdict_override: null }).key).toBe('passed');
    expect(verdictView({ verdict: 'violation', verdict_override: 'passed' }).key).toBe('counted');
    expect(verdictView({ verdict: 'passed', verdict_override: 'annulled' }).key).toBe('annulled');
    render(<VerdictBadge data={base} />);
    expect(screen.getByText('Нарушитель')).toHaveAttribute('title', 'Нарушений: 4, сумма тяжести: 14');
  });

  it('«Аннулировать» требует причину и отправляет решение на сервер', async () => {
    vi.mocked(api.patch).mockResolvedValue({ session_id: 's1', ...base, verdict_override: 'annulled', override_reason: 'Телефон на видео', override_at: '2026-09-11T10:00:00Z', annulled: true });
    const onChange = vi.fn();
    render(
      <ToastProvider>
        <VerdictPanel sessionId="s1" data={base} onChange={onChange} />
      </ToastProvider>,
    );
    expect(screen.getByText(/Нарушений: 4, сумма тяжести: 14/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Аннулировать' }));
    const confirm = screen.getAllByRole('button', { name: 'Аннулировать' }).at(-1)!;
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Причина решения/), { target: { value: 'Телефон на видео' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/sessions/s1/verdict-override', { action: 'annulled', reason: 'Телефон на видео' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ verdict_override: 'annulled', override_reason: 'Телефон на видео' })));
  });

  it('без прав проктор видит вердикт, но не кнопки решения', () => {
    useAuth.setState({ me: { permissions: ['incidents:review'], roles: ['proctor'] } as never, status: 'authenticated' });
    render(
      <ToastProvider>
        <VerdictPanel sessionId="s1" data={{ ...base, verdict_override: 'passed', override_reason: 'Ложное срабатывание', override_at: '2026-09-11T10:00:00Z' }} onChange={vi.fn()} />
      </ToastProvider>,
    );
    expect(screen.getByText('Засчитан')).toBeInTheDocument();
    expect(screen.getByText('Ложное срабатывание')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Аннулировать' })).toBeNull();
  });
});
