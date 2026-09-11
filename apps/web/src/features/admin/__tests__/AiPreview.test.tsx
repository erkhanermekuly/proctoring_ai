import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { registerBundle } from '@/shared/i18n';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';

registerBundle('admin', { ru, kk, en });

const profile = {
  id: 'p1',
  name: 'Custom KazTBU',
  kind: 'custom',
  version: 'custom-2',
  rule_version: 'risk-1.0.0',
  config: { weights: { phone: 0.7, head_away: 0.2 }, technical_weights: { camera_lost: 0.8 }, levels: { medium: 0.35, high: 0.65 }, window_seconds: 120 },
  disabled_signals: [],
  is_active: true,
  is_default: false,
  is_system: false,
  created_by: 'admin',
  change_note: null,
  organization_id: 'org',
  created_at: '2026-02-01T10:00:00Z',
};

const previewProfile = vi.fn((_id: string, _events: unknown[]) =>
  Promise.resolve({
    profile: { id: 'p1' },
    result: {
      score: 0.42,
      raw_score: 0.5,
      level: 'medium',
      academic_score: 0.42,
      technical_score: 0,
      contributions: [
        { signal: 'phone', s: 1, q: 0.9, w: 0.7, contribution: 0.63 },
        { signal: 'head_away', s: 0.8, q: 1, w: 0.2, contribution: 0.16 },
      ],
      interactions: [{ signals: ['phone', 'head_away'], gamma: 0.2, contribution: 0.16 }],
      technical: [],
      unconfirmed: [],
      rule_version: 'risk-1.0.0',
      evidence_trigger: true,
    },
    incidents: [],
    timeline: [],
  }),
);

vi.mock('../api', () => ({
  adminApi: {
    profiles: vi.fn(() => Promise.resolve({ items: [profile], total: 1 })),
    catalog: vi.fn(() =>
      Promise.resolve({
        rule_version: 'risk-1.0.0',
        events: [],
        signals: { phone: { category: 'academic' }, head_away: { category: 'academic' }, camera_lost: { category: 'technical' } },
        detectors: [],
        profiles: ['low', 'balanced', 'strict'],
      }),
    ),
    previewProfile: (id: string, events: unknown[]) => previewProfile(id, events),
    models: vi.fn(() => Promise.resolve({ items: [], total: 0 })),
    createProfile: vi.fn(),
    updateProfile: vi.fn(),
    setDefaultProfile: vi.fn(),
  },
}));

import { AiPage } from '../AiPage';

describe('AiPage — предпросмотр профиля риска', () => {
  it('считает риск по сценарию и показывает вклад сигналов', async () => {
    render(
      <MemoryRouter>
        <AiPage />
      </MemoryRouter>,
    );

    const row = (await screen.findByText('Custom KazTBU')).closest('tr');
    expect(row).not.toBeNull();
    fireEvent.click(row!);

    // предпросмотр по сохранённой версии профиля
    expect(await screen.findByText('Предпросмотр оценки риска')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Рассчитать' }));

    await waitFor(() => expect(previewProfile).toHaveBeenCalledTimes(1));
    expect(previewProfile.mock.calls[0]![0]).toBe('p1');

    expect(await screen.findByText('42%')).toBeInTheDocument();
    expect(screen.getByText(/решение принимает человек/)).toBeInTheDocument();
    expect(screen.getByLabelText('Вклад сигналов')).toBeInTheDocument();
    expect(screen.getByText('Evidence сохраняется')).toBeInTheDocument();
  });
});
