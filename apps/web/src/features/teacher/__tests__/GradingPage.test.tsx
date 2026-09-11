import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { registerBundle } from '@/shared/i18n';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';
import { GradingPage } from '../grading/GradingPage';

vi.mock('@/shared/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/shared/api/client')>('@/shared/api/client');
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() } };
});
import { api } from '@/shared/api/client';

registerBundle('teacher', { ru, kk, en });

/** Значение KPI-плитки по её подписи. */
function statValue(label: string): string {
  const tile = screen.getByText(label).closest('.stat');
  return within(tile as HTMLElement).getByText(/^\d+$/).textContent ?? '';
}

describe('GradingPage — ручная проверка (ТЗ §11)', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.get).mockImplementation((path: string) => {
      if (path === '/exams') return Promise.resolve({ items: [{ id: 'e1', title: 'Экзамен 1', status: 'PUBLISHED' }], total: 1 });
      if (path === '/exams/e1/grading')
        return Promise.resolve([
          { session_id: 's1', user_id: 'u1', full_name: 'Алихан Серик', question_id: 'q1', question_type: 'essay', question_text: 'Опишите human-in-the-loop', answer: { text: 'Решение принимает человек.' }, max_points: 5, manual_score: null, grader_comment: null, grading_status: 'PENDING_MANUAL' },
          { session_id: 's1', user_id: 'u1', full_name: 'Алихан Серик', question_id: 'q2', question_type: 'file_upload', question_text: 'Загрузите схему', answer: { media_id: 'm1', filename: 'arch.png', size: 2048 }, max_points: 5, manual_score: null, grader_comment: null, grading_status: 'PENDING_MANUAL' },
        ]);
      return Promise.resolve(null);
    });
    vi.mocked(api.post).mockResolvedValue({ question_id: 'q1', version: 2, updated_at: '', is_final: true });
  });

  it('показывает ответ эссе и файл, отправляет оценку и комментарий', async () => {
    render(
      <MemoryRouter>
        <GradingPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Решение принимает человек.')).toBeInTheDocument();
    expect(screen.getByText(/arch\.png/)).toBeInTheDocument();
    expect(statValue('Ожидает проверки')).toBe('2');
    fireEvent.change(screen.getAllByLabelText('Балл (макс. 5) *')[0]!, { target: { value: '4' } });
    fireEvent.change(screen.getAllByLabelText('Комментарий студенту')[0]!, { target: { value: 'Хорошо' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Оценить' })[0]!);
    await waitFor(() => expect(vi.mocked(api.post)).toHaveBeenCalledWith('/sessions/s1/answers/q1/grade', { score: 4, comment: 'Хорошо' }));
    await waitFor(() => expect(statValue('Ожидает проверки')).toBe('1'));
  });

  it('не отправляет балл выше максимума', async () => {
    render(
      <MemoryRouter>
        <GradingPage />
      </MemoryRouter>,
    );
    await screen.findByText('Решение принимает человек.');
    fireEvent.change(screen.getAllByLabelText('Балл (макс. 5) *')[0]!, { target: { value: '9' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Оценить' })[0]!);
    expect(await screen.findByText('Балл должен быть от 0 до 5')).toBeInTheDocument();
    expect(vi.mocked(api.post)).not.toHaveBeenCalled();
  });

  it('быстрая кнопка «Максимум» подставляет максимальный балл', async () => {
    render(
      <MemoryRouter>
        <GradingPage />
      </MemoryRouter>,
    );
    await screen.findByText('Решение принимает человек.');
    fireEvent.click(screen.getAllByRole('button', { name: 'Поставить 5 из 5' })[0]!);
    expect(screen.getAllByLabelText('Балл (макс. 5) *')[0]!).toHaveValue(5);
  });
});
