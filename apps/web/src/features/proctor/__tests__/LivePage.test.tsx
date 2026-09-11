import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { registerBundle } from '@/shared/i18n';
import { useAuth } from '@/app/auth/store';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';
import type { Participant } from '../api';

vi.mock('@/shared/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/shared/api/client')>('@/shared/api/client');
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() } };
});
vi.mock('@/shared/api/ws', () => ({
  WS_BASE: '/api/v1/ws',
  WsClient: class {
    on() {
      return () => undefined;
    }
    connect() {}
    close() {}
  },
}));

import { api } from '@/shared/api/client';
import { LivePage } from '../LivePage';

registerBundle('proctor', { ru, kk, en });

function participant(over: Partial<Participant> & { session_id: string; name: string }): Participant {
  const { name, ...rest } = over;
  return {
    exam_id: 'e1',
    user: { id: `u-${rest.session_id}`, full_name: name, student_id: '2026-001' },
    status: 'IN_PROGRESS',
    identity_status: 'VERIFIED',
    proctoring_mode: 'HYBRID',
    started_at: '2026-09-09T10:00:00Z',
    deadline_at: '2026-09-09T11:00:00Z',
    sensor_status: { camera: 'ok', mic: 'ok', screen_share: 'ok', network: 'ok' },
    risk: { score: 0.1, level: 'low', academic_score: 0.1, technical_score: 0, top_factors: [] },
    incident_counts: {},
    last_events: [],
    last_heartbeat_at: '2026-09-09T10:30:00Z',
    offline: false,
    offline_since: null,
    reconnect_count: 0,
    live_video_allowed: true,
    screen_monitoring: true,
    ai_fallback: false,
    ...rest,
  } as Participant;
}

const calm = participant({ session_id: 's1', name: 'Айгүл Серікова' });
const risky = participant({
  session_id: 's2',
  name: 'Пётр Иванов',
  risk: { score: 0.82, level: 'high', academic_score: 0.82, technical_score: 0.05, top_factors: [{ signal: 'phone', contribution: 0.4 }] },
  incident_counts: { NEEDS_REVIEW: 2 },
});

function renderLive(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/proctor/live/e1${search}`]}>
      <Routes>
        <Route path="/proctor/live/:examId" element={<LivePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('LivePage (ТЗ §9): очередь по risk score и фильтры', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.get).mockImplementation((path: string) => {
      if (path === '/proctor/exams') return Promise.resolve([{ id: 'e1', title: 'Demo: Архитектура ИС' }]);
      if (path === '/proctor/live') return Promise.resolve({ exam_id: 'e1', server_time: '2026-09-09T10:30:00Z', total: 2, participants: [calm, risky] });
      return Promise.resolve(null);
    });
    useAuth.setState({ me: { permissions: ['proctor:live', 'incidents:review'], roles: ['proctor'], user: {} } as never, status: 'authenticated' });
  });

  it('сортирует участников по риску и выделяет строку высокого риска', async () => {
    renderLive();
    expect(await screen.findByText('Пётр Иванов')).toBeInTheDocument();
    const rows = screen.getAllByRole('row').slice(1); // без шапки
    expect(rows[0]).toHaveTextContent('Пётр Иванов');
    expect(rows[0]).toHaveClass('row--danger');
    expect(rows[1]).toHaveTextContent('Айгүл Серікова');
  });

  it('фильтр «требуют внимания» сохраняется в URL и сужает список', async () => {
    renderLive();
    expect(await screen.findByText('Айгүл Серікова')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Требуют внимания/ }));
    await waitFor(() => expect(screen.queryByText('Айгүл Серікова')).not.toBeInTheDocument());
    expect(screen.getByText('Пётр Иванов')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Требуют внимания/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('фильтр уровня риска из URL уходит в запрос /proctor/live', async () => {
    renderLive('?level=high');
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/proctor/live', expect.objectContaining({ query: expect.objectContaining({ min_level: 'high', exam_id: 'e1' }) })));
  });

  it('переключение на плитки показывает карточки участников с risk-метром', async () => {
    renderLive('?view=tiles');
    expect(await screen.findByText('Пётр Иванов')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getAllByRole('meter', { name: /Risk score/ }).length).toBeGreaterThan(0);
  });
});
