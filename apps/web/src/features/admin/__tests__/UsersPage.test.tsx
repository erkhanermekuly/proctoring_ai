import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { registerBundle } from '@/shared/i18n';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';

registerBundle('admin', { ru, kk, en });

const users = [
  { id: 'u1', email: 'a@kaztbu.edu.kz', full_name: 'Айгүл Сағынова', student_id: '2101', roles: ['student'], is_active: true, auth_provider: 'local', mfa_enabled: false, created_at: '2026-01-01T10:00:00Z' },
  { id: 'u2', email: 'b@kaztbu.edu.kz', full_name: 'Бекзат Ермеков', student_id: '2102', roles: ['student'], is_active: true, auth_provider: 'local', mfa_enabled: false, created_at: '2026-01-02T10:00:00Z' },
];

const deactivate = vi.fn((_id: string) => Promise.resolve({}));

vi.mock('../api', () => ({
  adminApi: {
    users: vi.fn(() => Promise.resolve({ items: users, total: users.length })),
    deactivate: (id: string) => deactivate(id),
    activate: vi.fn(() => Promise.resolve({})),
    setRoles: vi.fn(() => Promise.resolve({})),
    userAudit: vi.fn(() => Promise.resolve({ items: [], total: 0 })),
    createUser: vi.fn(),
    updateUser: vi.fn(),
    resetPassword: vi.fn(),
    importUsers: vi.fn(),
  },
}));

import { UsersPage } from '../UsersPage';

describe('UsersPage — массовые операции', () => {
  beforeEach(() => deactivate.mockClear());

  it('деактивирует выбранных пользователей после подтверждения', async () => {
    render(
      <MemoryRouter>
        <UsersPage />
      </MemoryRouter>,
    );

    await screen.findByText('Айгүл Сағынова');

    fireEvent.click(screen.getByLabelText('Выбрать все строки'));
    expect(screen.getByText('Выбрано: 2')).toBeInTheDocument();

    // первая кнопка «Деактивировать» — в панели массовых действий
    fireEvent.click(screen.getAllByRole('button', { name: 'Деактивировать' })[0]!);

    expect(await screen.findByText('Деактивировать выбранных пользователей?')).toBeInTheDocument();
    expect(screen.getByText(/2 учётных записей потеряют доступ/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));

    await waitFor(() => expect(deactivate).toHaveBeenCalledTimes(2));
    expect(deactivate).toHaveBeenCalledWith('u1');
    expect(deactivate).toHaveBeenCalledWith('u2');
  });
});
