import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useAuth } from '../store';
import { LoginPage } from '../LoginPage';

describe('LoginPage — проверка полей до запроса (ТЗ §27)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function renderPage() {
    return render(
      <MemoryRouter>
        <LoginPage />
      </MemoryRouter>,
    );
  }

  it('пустая форма не уходит на сервер: подсказка вместо технической ошибки 422', async () => {
    const login = vi.spyOn(useAuth.getState(), 'login');
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: /Войти$/ }));

    await waitFor(() => expect(screen.getByText('Введите email или логин')).toBeInTheDocument());
    expect(login).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/Email или логин/)).toHaveAttribute('aria-invalid', 'true');
  });

  it('заполненный email без пароля — подсказка про пароль', async () => {
    const login = vi.spyOn(useAuth.getState(), 'login');
    renderPage();

    fireEvent.change(screen.getByLabelText(/Email или логин/), { target: { value: 'student@example.edu' } });
    fireEvent.click(screen.getByRole('button', { name: /Войти$/ }));

    await waitFor(() => expect(screen.getByText('Введите пароль')).toBeInTheDocument());
    expect(login).not.toHaveBeenCalled();
  });

  it('подсказка снимается, как только пользователь начинает вводить', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /Войти$/ }));
    await waitFor(() => expect(screen.getByText('Введите email или логин')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText(/Email или логин/), { target: { value: 's' } });

    expect(screen.queryByText('Введите email или логин')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Email или логин/)).not.toHaveAttribute('aria-invalid');
  });
});
