import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { useAuth } from '../store';
import { useIdleLogout, IDLE_LIMIT_MS } from '../useIdleLogout';

function Probe({ disabled }: { disabled?: boolean }) {
  useIdleLogout({ disabled });
  return <div>рабочая область</div>;
}

function renderProbe(disabled?: boolean) {
  return render(
    <MemoryRouter initialEntries={['/proctor']}>
      <Routes>
        <Route path="/proctor" element={<Probe disabled={disabled} />} />
        <Route path="/login" element={<div>страница входа</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Автовыход по бездействию (ТЗ §22)', () => {
  let logout: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    logout = vi.fn().mockResolvedValue(undefined);
    useAuth.setState({ status: 'authenticated', logout } as never);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('через 30 минут без действий сеанс закрывается и уводит на страницу входа', async () => {
    const { getByText } = renderProbe();
    await vi.advanceTimersByTimeAsync(IDLE_LIMIT_MS - 1000);
    expect(logout).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(logout).toHaveBeenCalledTimes(1);
    // редирект ставится после завершения logout(); findByText здесь не годится —
    // он ждёт настоящего времени, которого при фейковых таймерах не наступает
    await vi.advanceTimersByTimeAsync(0);
    expect(getByText('страница входа')).toBeInTheDocument();
  });

  it('действие пользователя продлевает сеанс', async () => {
    renderProbe();
    await vi.advanceTimersByTimeAsync(IDLE_LIMIT_MS - 5000);
    window.dispatchEvent(new Event('keydown'));
    await vi.advanceTimersByTimeAsync(IDLE_LIMIT_MS - 5000);
    expect(logout).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(6000);
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it('на экране экзамена не срабатывает: студент может долго думать молча', async () => {
    renderProbe(true);
    await vi.advanceTimersByTimeAsync(IDLE_LIMIT_MS * 2);
    expect(logout).not.toHaveBeenCalled();
  });

  it('у неаутентифицированного пользователя таймер не заводится', async () => {
    useAuth.setState({ status: 'anonymous' } as never);
    renderProbe();
    await vi.advanceTimersByTimeAsync(IDLE_LIMIT_MS * 2);
    expect(logout).not.toHaveBeenCalled();
  });
});
