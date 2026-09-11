import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { registerBundle } from '@/shared/i18n';
import { useAuth } from '@/app/auth/store';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';
import type { Incident } from '../api';

vi.mock('@/shared/api/client', async () => {
  const actual = await vi.importActual<typeof import('@/shared/api/client')>('@/shared/api/client');
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), put: vi.fn() } };
});

import { api } from '@/shared/api/client';
import { IncidentsQueuePage } from '../IncidentsQueuePage';

registerBundle('proctor', { ru, kk, en });

const base: Incident = {
  id: 'i1', session_id: 's1', exam_id: 'e1', incident_type: 'PHONE_DETECTED', family: 'objects', status: 'NEEDS_REVIEW', severity: 'high', base_severity: 'high', is_technical: false, escalated: false,
  started_at: '2026-09-09T10:00:00Z', ended_at: null, summary: null, factors: null, risk_contribution: 0.4, max_confidence: 0.9, mean_quality: 0.8,
  source: 'auto', escalated_to: null, last_decision: null, last_reviewed_at: null, evidence_expected: true, created_at: '2026-09-09T10:00:00Z',
};
const items: Incident[] = [base, { ...base, id: 'i2', incident_type: 'GAZE_AWAY', severity: 'medium' }, { ...base, id: 'i3', incident_type: 'TAB_HIDDEN', severity: 'low' }];

function renderQueue() {
  return render(
    <MemoryRouter initialEntries={['/proctor/incidents']}>
      <IncidentsQueuePage />
    </MemoryRouter>,
  );
}

describe('IncidentsQueuePage (ТЗ §9): массовый review и фильтры в URL', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset();
    vi.mocked(api.patch).mockReset();
    vi.mocked(api.get).mockImplementation((path: string) => {
      if (path === '/proctor/exams') return Promise.resolve([{ id: 'e1', title: 'Demo' }]);
      if (path === '/incidents') return Promise.resolve({ items, total: items.length });
      return Promise.resolve(null);
    });
    vi.mocked(api.patch).mockImplementation((path: string) => Promise.resolve({ ...base, id: path.split('/')[2], status: 'CONFIRMED' }));
    useAuth.setState({ me: { permissions: ['incidents:review'], roles: ['proctor'], user: {} } as never, status: 'authenticated' });
  });

  it('по умолчанию запрашивает очередь на review без технических инцидентов', async () => {
    renderQueue();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/incidents', { query: expect.objectContaining({ status: 'NEEDS_REVIEW', is_technical: false }) }));
  });

  it('решение по нескольким инцидентам отправляется отдельными review с общим комментарием', async () => {
    renderQueue();
    await screen.findAllByText('Телефон');
    const checks = screen.getAllByRole('checkbox');
    fireEvent.click(checks[0]!);
    fireEvent.click(checks[1]!);

    const bulk = screen.getByRole('region', { name: 'Массовое решение' });
    expect(bulk).toHaveTextContent('Выбрано инцидентов: 2');
    fireEvent.click(within(bulk).getByText('Подтвердить'));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Исходные события не изменяются');
    fireEvent.change(within(dialog).getByLabelText('Комментарий'), { target: { value: 'Проверено вручную' } });
    fireEvent.click(within(dialog).getByText('Применить решение'));

    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2));
    expect(api.patch).toHaveBeenCalledWith('/incidents/i1/review', { decision: 'CONFIRMED', comment: 'Проверено вручную' });
    expect(api.patch).toHaveBeenCalledWith('/incidents/i2/review', { decision: 'CONFIRMED', comment: 'Проверено вручную' });
  });

  it('горячая клавиша R предлагает отклонить активный инцидент с подтверждением', async () => {
    renderQueue();
    await screen.findAllByText('Телефон');
    // активный инцидент выбирается в эффекте после отрисовки списка
    await waitFor(() => expect(document.querySelector('.pr-queue__item--active')).not.toBeNull());
    fireEvent.keyDown(document.body, { key: 'r' });
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Отклонён');
    expect(api.patch).not.toHaveBeenCalled();
  });
});
