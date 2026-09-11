import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { registerBundle } from '@/shared/i18n';
import { useAuth } from '@/app/auth/store';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';
import { ExamListPage } from '../exams/ExamListPage';

vi.mock('@/shared/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/shared/api/client')>('@/shared/api/client');
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() } };
});
import { api } from '@/shared/api/client';

registerBundle('teacher', { ru, kk, en });

const exam = {
  id: 'e1', title: 'Demo: Архитектура ИС', status: 'PUBLISHED', proctoring_mode: 'HYBRID', course_id: 'c1', window_start: null, window_end: null,
  duration_minutes: 45, max_attempts: 2, question_count: 10, updated_at: '2026-09-01T10:00:00Z', sections: [],
};

describe('ExamListPage (ТЗ §8)', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.get).mockImplementation((path: string) => {
      if (path === '/exams') return Promise.resolve({ items: [exam], total: 1, page: 1, page_size: 200 });
      if (path === '/exams/e1') return Promise.resolve(exam);
      if (path === '/courses') return Promise.resolve({ items: [{ id: 'c1', code: 'CS301', title: 'Архитектура ИС', is_archived: false }], total: 1 });
      if (path === '/policies' || path === '/ai/profiles') return Promise.reject(Object.assign(new Error('nf'), { status: 404 }));
      return Promise.resolve(null);
    });
    useAuth.setState({ me: { permissions: ['exams:read', 'exams:write'], roles: ['teacher'] } as never, status: 'authenticated' });
  });

  it('показывает экзамены, курс, сводку и кнопку создания; фильтр статуса передаётся в запрос', async () => {
    render(
      <MemoryRouter>
        <ExamListPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Demo: Архитектура ИС')).toBeInTheDocument();
    expect(screen.getByText('Архитектура ИС')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Новый экзамен' })).toBeInTheDocument();
    // сводка раздела: всего экзаменов — 1, опубликовано — 1
    const totalStat = screen.getByText('Всего экзаменов').closest('.stat');
    expect(within(totalStat as HTMLElement).getByText('1')).toBeInTheDocument();
    expect(vi.mocked(api.get)).toHaveBeenCalledWith('/exams', expect.objectContaining({ query: expect.objectContaining({ mine: true }) }));
    fireEvent.click(screen.getByRole('button', { name: 'Черновики' }));
    await waitFor(() => expect(vi.mocked(api.get)).toHaveBeenCalledWith('/exams', expect.objectContaining({ query: expect.objectContaining({ status: 'DRAFT' }) })));
  });

  it('скрывает кнопку создания без права exams:write', async () => {
    useAuth.setState({ me: { permissions: ['exams:read'], roles: ['teacher'] } as never, status: 'authenticated' });
    render(
      <MemoryRouter>
        <ExamListPage />
      </MemoryRouter>,
    );
    await screen.findByText('Demo: Архитектура ИС');
    expect(screen.queryByRole('button', { name: 'Новый экзамен' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Дублировать' })).toBeNull();
  });

  it('дублирует экзамен: подтверждение и создание черновика-копии', async () => {
    vi.mocked(api.post).mockResolvedValue({ ...exam, id: 'e2', title: 'Demo: Архитектура ИС (копия)', status: 'DRAFT', sections: [] });
    render(
      <MemoryRouter>
        <ExamListPage />
      </MemoryRouter>,
    );
    await screen.findByText('Demo: Архитектура ИС');
    fireEvent.click(screen.getByRole('button', { name: 'Дублировать' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Дублировать экзамен?');
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    await waitFor(() =>
      expect(vi.mocked(api.post)).toHaveBeenCalledWith('/exams', expect.objectContaining({ title: 'Demo: Архитектура ИС (копия)', duration_minutes: 45, max_attempts: 2 })),
    );
  });
});
