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

function renderWizard() {
  return render(
    <MemoryRouter initialEntries={['/teacher/exams/new']}>
      <Routes>
        <Route path="/teacher/exams/new" element={<ExamCreatePage />} />
        <Route path="/teacher/exams/:id" element={<div>страница экзамена</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

const next = () => fireEvent.click(screen.getByRole('button', { name: /^Далее/ }));

describe('Мастер создания экзамена (ТЗ §8)', () => {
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

  it('без названия дальше не пускает; сводка показывает введённое', async () => {
    renderWizard();
    expect(screen.getByText('Шаг 1 из 4: Основное')).toBeInTheDocument();
    next();
    expect(await screen.findByText('Обязательное поле')).toBeInTheDocument();
    expect(screen.getByText('Шаг 1 из 4: Основное')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Название/), { target: { value: 'Итоговый тест' } });
    // исправленное поле перестаёт подсвечиваться сразу
    expect(screen.queryByText('Обязательное поле')).not.toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Сводка' })).toHaveTextContent('Итоговый тест');
    next();
    expect(screen.getByText('Шаг 2 из 4: Время и попытки')).toBeInTheDocument();
  });

  it('проходит все шаги, создаёт экзамен и ведёт к добавлению вопросов', async () => {
    vi.mocked(api.post).mockResolvedValue({ id: 'e42', title: 'Итоговый тест' });
    renderWizard();
    fireEvent.change(screen.getByLabelText(/Название/), { target: { value: 'Итоговый тест' } });
    next();
    fireEvent.change(screen.getByLabelText(/Длительность/), { target: { value: '45' } });
    next();
    // режим прокторинга — карточками, Hybrid рекомендован и выбран по умолчанию
    expect(screen.getByRole('radio', { name: /Hybrid|Гибрид/ })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /Manual|Ручной/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Демонстрация экрана/ }));
    next();
    fireEvent.click(screen.getByRole('button', { name: /Создать экзамен/ }));

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [path, body] = vi.mocked(api.post).mock.calls[0]!;
    expect(path).toBe('/exams');
    expect(body).toMatchObject({ title: 'Итоговый тест', duration_minutes: 45, proctoring_mode: 'MANUAL', require_screen_share: false });
    expect(await screen.findByText('страница экзамена')).toBeInTheDocument();
  });

  it('с последнего шага можно вернуться к пройденному, но не перепрыгнуть вперёд', () => {
    renderWizard();
    fireEvent.change(screen.getByLabelText(/Название/), { target: { value: 'Тест' } });
    next();
    // шаг 3 ещё не пройден — это не кнопка
    expect(screen.queryByRole('button', { name: /Прокторинг/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Основное/ }));
    expect(screen.getByText('Шаг 1 из 4: Основное')).toBeInTheDocument();
  });
});
