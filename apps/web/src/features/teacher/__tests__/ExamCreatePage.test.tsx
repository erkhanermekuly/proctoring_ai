import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { registerBundle } from '@/shared/i18n';
import { useAuth } from '@/app/auth/store';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';
import { ExamCreatePage } from '../exams/ExamCreatePage';

vi.mock('@/shared/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/shared/api/client')>('@/shared/api/client');
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() } };
});
import { api } from '@/shared/api/client';

registerBundle('teacher', { ru, kk, en });

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/teacher/exams/new']}>
      <Routes>
        <Route path="/teacher/exams/new" element={<ExamCreatePage />} />
        <Route path="/teacher/exams/:id" element={<div>страница экзамена</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

const submit = () => fireEvent.click(screen.getByRole('button', { name: /Создать экзамен/ }));

describe('Создание экзамена (ТЗ §8)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(api.get).mockReset();
    vi.mocked(api.post).mockReset();
    vi.mocked(api.get).mockImplementation((path: string) => {
      if (path.startsWith('/courses')) return Promise.resolve({ items: [{ id: 'c1', code: 'IS-301', title: 'Архитектура ИС', is_archived: false }], total: 1, page: 1, page_size: 200 });
      return Promise.resolve([]);
    });
    useAuth.setState({ me: { permissions: ['exams:read', 'exams:write'], roles: ['teacher'] } as never, status: 'authenticated' });
  });

  it('для создания достаточно названия; остальное свёрнуто и имеет значения по умолчанию', async () => {
    vi.mocked(api.post).mockResolvedValue({ id: 'e42', title: 'Итоговый тест' });
    renderPage();
    // настройки времени и прокторинга свёрнуты в «Настроить подробнее» и не мешают на старте
    expect(screen.getByText(/Настроить подробнее/).closest('details')).not.toHaveAttribute('open');

    fireEvent.change(screen.getByLabelText(/Название/), { target: { value: 'Итоговый тест' } });
    expect(screen.getByRole('complementary', { name: 'Сводка' })).toHaveTextContent('Итоговый тест');
    submit();

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [path, body] = vi.mocked(api.post).mock.calls[0]!;
    expect(path).toBe('/exams');
    // значения по умолчанию подставляются без участия преподавателя (ТЗ §5: Hybrid по умолчанию)
    expect(body).toMatchObject({ title: 'Итоговый тест', duration_minutes: 60, max_attempts: 1, proctoring_mode: 'HYBRID' });
    expect(await screen.findByText('страница экзамена')).toBeInTheDocument();
  });

  it('без названия не создаёт и показывает ошибку', async () => {
    renderPage();
    submit();
    expect(await screen.findByText('Обязательное поле')).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();

    // исправленное поле перестаёт подсвечиваться сразу
    fireEvent.change(screen.getByLabelText(/Название/), { target: { value: 'Тест' } });
    expect(screen.queryByText('Обязательное поле')).not.toBeInTheDocument();
  });

  it('подробные настройки раскрываются и попадают в запрос', async () => {
    vi.mocked(api.post).mockResolvedValue({ id: 'e43', title: 'Тест' });
    renderPage();
    fireEvent.change(screen.getByLabelText(/Название/), { target: { value: 'Тест' } });
    fireEvent.click(screen.getByText(/Настроить подробнее/));

    fireEvent.change(screen.getByLabelText(/Длительность/), { target: { value: '45' } });
    expect(screen.getByRole('radio', { name: /Hybrid|Гибрид/ })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /Manual|Ручной/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Демонстрация экрана/ }));
    submit();

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [, body] = vi.mocked(api.post).mock.calls[0]!;
    expect(body).toMatchObject({ duration_minutes: 45, proctoring_mode: 'MANUAL', require_screen_share: false });
  });

  it('курс создаётся прямо в форме экзамена — достаточно названия', async () => {
    vi.mocked(api.post).mockImplementation((path: string) =>
      path === '/courses' ? Promise.resolve({ id: 'c9', code: 'BAZY-DANNYH', title: 'Базы данных', is_archived: false }) : Promise.resolve({ id: 'e44', title: 'Тест' }),
    );
    renderPage();
    await screen.findByRole('option', { name: /Архитектура ИС/ });

    fireEvent.change(screen.getByLabelText(/^Курс/), { target: { value: '__new__' } });
    fireEvent.change(screen.getByLabelText(/Новый курс/), { target: { value: 'Базы данных' } });
    fireEvent.click(screen.getByRole('button', { name: /Добавить/ }));

    // код курса не спрашивается — его генерирует сервер
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/courses', { title: 'Базы данных' }));
    // созданный курс сразу выбран
    await waitFor(() => expect(screen.getByLabelText(/^Курс/)).toHaveValue('c9'));
  });
});
