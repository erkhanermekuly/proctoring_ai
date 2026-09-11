import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { registerBundle } from '@/shared/i18n';
import { useAuth } from '@/app/auth/store';
import { ToastProvider } from '@/shared/ui/Toast';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';
import { SectionsTab } from '../exams/SectionsTab';
import type { Exam } from '../api';

vi.mock('@/shared/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/shared/api/client')>('@/shared/api/client');
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() } };
});
import { api } from '@/shared/api/client';

registerBundle('teacher', { ru, kk, en });

const base = { id: 'e1', title: 'Веб программирование', status: 'DRAFT', sections: [], question_count: 0, max_score: 0 } as unknown as Exam;
const withQuestion = {
  ...base,
  question_count: 1,
  max_score: 2,
  sections: [{ id: 's1', exam_id: 'e1', title: 'Вопросы', order_index: 0, bank_id: 'b-own', random_count: null, shuffle_questions: null, points_override: null, questions: [{ id: 'sq1', question_id: 'q1', order_index: 0, points: null, question_type: 'single_choice', text: 'Переменные деген?', difficulty: 3, category: null }] }],
} as unknown as Exam;

function renderTab(exam: Exam, onChange = vi.fn()) {
  render(
    <MemoryRouter>
      <ToastProvider>
        <SectionsTab exam={exam} onChange={onChange} />
      </ToastProvider>
    </MemoryRouter>,
  );
  return onChange;
}

describe('Вопросы прямо в экзамене — без ручной работы с банками и секциями', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.delete).mockReset();
    vi.mocked(api.get).mockImplementation((path: string) => Promise.resolve(path === '/questions/banks' ? [{ id: 'b-own', title: 'Вопросы экзамена «Веб программирование»', exam_id: 'e1', categories: [], question_count: 1 }] : null));
    useAuth.setState({ me: { permissions: ['exams:read', 'exams:write', 'questions:write'], roles: ['teacher'] } as never, status: 'authenticated' });
  });

  it('«Добавить вопрос» → тип, текст, варианты, баллы → вопрос уходит в экзамен', async () => {
    vi.mocked(api.post).mockResolvedValue(withQuestion);
    const onChange = renderTab(base);
    expect(screen.getByText('Вопросов пока нет')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Добавить вопрос' })[0]!);
    fireEvent.change(await screen.findByLabelText(/Текст вопроса/), { target: { value: 'Переменные деген?' } });
    fireEvent.change(screen.getByLabelText('Вариант 1'), { target: { value: 'Контейнер для значения' } });
    fireEvent.change(screen.getByLabelText('Вариант 2'), { target: { value: 'Функция' } });
    fireEvent.click(screen.getByLabelText('Правильный вариант 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/exams/e1/questions', expect.objectContaining({ question_type: 'single_choice', text: 'Переменные деген?', section_id: null })));
    const body = vi.mocked(api.post).mock.calls[0]![1] as { options: { text: string; is_correct: boolean }[] };
    expect(body.options.filter((o) => o.is_correct).map((o) => o.text)).toEqual(['Контейнер для значения']);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(withQuestion));
    // форма очищена для следующего вопроса
    expect((screen.getByLabelText(/Текст вопроса/) as HTMLTextAreaElement).value).toBe('');
  });

  it('у вопроса — «Изменить» и «Убрать»; собственный банк экзамена не показывается', async () => {
    vi.mocked(api.delete).mockResolvedValue(base);
    const onChange = renderTab(withQuestion);
    expect(screen.getByText('Переменные деген?')).toBeInTheDocument();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/questions/banks', expect.anything()));
    expect(screen.queryByText(/Банк вопросов:/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Изменить вопрос' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Убрать вопрос из экзамена' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/exams/e1/sections/s1/questions/q1'));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(base));
  });
});
