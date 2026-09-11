import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { IncidentCard } from '../IncidentCard';
import type { Incident } from '../api';
import { useAuth } from '@/app/auth/store';
import { registerBundle } from '@/shared/i18n';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';

registerBundle('proctor', { ru, kk, en });

const review = vi.fn();
vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return { ...actual, proctorApi: { ...actual.proctorApi, review: (...a: unknown[]) => review(...a), incident: vi.fn() } };
});

const incident: Incident = {
  id: 'i1', session_id: 's1', exam_id: 'e1', incident_type: 'PHONE_DETECTED', family: 'objects', status: 'NEEDS_REVIEW', severity: 'high', base_severity: 'high', is_technical: false, escalated: false,
  started_at: '2026-09-09T10:00:00Z', ended_at: '2026-09-09T10:00:05Z', summary: 'Телефон', factors: { signals: ['phone'], co_occurring_families: ['attention'] }, risk_contribution: 0.63, max_confidence: 0.95, mean_quality: 0.9,
  source: 'auto', escalated_to: null, last_decision: null, last_reviewed_at: null, evidence_expected: true, created_at: '2026-09-09T10:00:00Z',
};

describe('IncidentCard (ТЗ §9: подтверждение/отклонение без изменения исходной записи)', () => {
  beforeEach(() => {
    review.mockReset();
    useAuth.setState({ me: { permissions: ['incidents:review', 'incidents:escalate', 'evidence:read'], roles: ['proctor'], user: {} } as never });
  });

  it('показывает факторы и отправляет решение с комментарием', async () => {
    review.mockResolvedValue({ ...incident, status: 'CONFIRMED' });
    const onChanged = vi.fn();
    render(<IncidentCard incident={incident} onChanged={onChanged} />);
    expect(screen.getByText(/phone/)).toBeInTheDocument();
    expect(screen.getByText(/attention/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Комментарий'), { target: { value: 'Телефон в руках' } });
    fireEvent.click(screen.getByText('Подтвердить'));
    await waitFor(() => expect(review).toHaveBeenCalledWith('i1', { decision: 'CONFIRMED', comment: 'Телефон в руках' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('проктор не может менять уже принятое решение (только комиссия)', () => {
    render(<IncidentCard incident={{ ...incident, status: 'CONFIRMED' }} />);
    expect(screen.queryByText('Подтвердить')).not.toBeInTheDocument();
    expect(screen.getByText(/только комиссия/)).toBeInTheDocument();
  });

  it('комиссия видит кнопки решения для CONFIRMED', () => {
    useAuth.setState({ me: { permissions: ['incidents:review', 'incidents:final'], roles: ['committee'], user: {} } as never });
    render(<IncidentCard incident={{ ...incident, status: 'CONFIRMED' }} />);
    expect(screen.getByText('Отклонить')).toBeInTheDocument();
  });
});
