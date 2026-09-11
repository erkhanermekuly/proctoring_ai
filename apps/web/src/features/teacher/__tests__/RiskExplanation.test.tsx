import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RiskExplanation, type RiskExplanationData } from '@/shared/ui/RiskExplanation';
import { SessionTimeline } from '@/shared/ui/SessionTimeline';

const data: RiskExplanationData = {
  session_id: 's1', session_status: 'COMPLETED', risk: null, evaluated_at: '2026-09-01T10:00:00Z', reference: 'peak', score: 0.42, raw_score: 0.5, level: 'medium', academic_score: 0.4, technical_score: 0.1,
  contributions: [{ signal: 'gaze_away', s: 0.8, q: 0.9, w: 0.3, contribution: 0.216, event_ids: ['e1', 'e2'] }, { signal: 'phone', s: 0.5, q: 0.7, w: 0.6, contribution: 0.21, event_ids: ['e3'] }],
  interactions: [{ signals: ['gaze_away', 'phone'], gamma: 0.2, contribution: 0.08 }],
  technical: [{ signal: 'network_lost', s: 1, q: 1, w: 0.1, contribution: 0.1, event_ids: [] }],
  unconfirmed: [], profile: { name: 'balanced', version: '1.0', rule_version: 'r1' }, excluded_incidents: 1, evidence_trigger: true,
};

describe('RiskExplanation (ТЗ §15, §27)', () => {
  it('показывает contributing signals, сочетания, технические сигналы, профиль и дисклеймер', () => {
    render(<RiskExplanation data={data} />);
    expect(screen.getByText('Взгляд вне зоны')).toBeInTheDocument();
    expect(screen.getByText('Телефон')).toBeInTheDocument();
    expect(screen.getByText(/Взгляд вне зоны \+ Телефон/)).toBeInTheDocument();
    expect(screen.getByText('Сеть потеряна')).toBeInTheDocument();
    expect(screen.getByText(/balanced/)).toBeInTheDocument();
    expect(screen.getByText(/r1/)).toBeInTheDocument();
    expect(screen.getByText(/Исключено инцидентов/)).toBeInTheDocument();
    expect(screen.getByText(/Единичный AI-сигнал не является доказанным нарушением/)).toBeInTheDocument();
    expect(screen.getByRole('meter')).toHaveAttribute('aria-valuenow', '42');
  });
});

describe('SessionTimeline (ТЗ §8, §16)', () => {
  it('рендерит события с фильтрами по виду и переводит типы событий', () => {
    const items = [
      { ts: '2026-09-01T10:00:00Z', kind: 'event' as const, id: 'e1', title: 'FACE_MISSING', severity: 'medium', is_technical: false, ended_at: '2026-09-01T10:00:08Z', data: { confidence: 0.9, quality_score: 0.8 } },
      { ts: '2026-09-01T10:01:00Z', kind: 'incident' as const, id: 'i1', title: 'PHONE_DETECTED', severity: 'high', is_technical: false, ended_at: null, data: { summary: 'Сводка' } },
      { ts: '2026-09-01T10:02:00Z', kind: 'status' as const, id: null, title: 'TEMP_OFFLINE', severity: null, is_technical: true, ended_at: null, data: {} },
    ];
    render(<SessionTimeline items={items} onSelect={() => undefined} />);
    expect(screen.getByText('Лицо не видно')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Телефон' })).toBeInTheDocument();
    expect(screen.getByText('Сводка')).toBeInTheDocument();
    expect(screen.getByLabelText('Событие (1)')).toBeChecked();
  });
});
