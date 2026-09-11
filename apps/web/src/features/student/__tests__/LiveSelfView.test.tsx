import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { registerBundle } from '@/shared/i18n';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';
import { LiveSelfView } from '../exam/LiveSelfView';

registerBundle('student', { ru, kk, en });

describe('LiveSelfView — плашка локального ИИ (как в OpenProctorAI, ADR-022)', () => {
  it('без нарушений — зелёная «AI-мониторинг»', () => {
    render(<LiveSelfView stream={null} viewers={[]} showVideo ai={{ active: false, code: null, message: null, hints: [] }} />);
    const pill = screen.getByText('AI-мониторинг').closest('.self-view__ai')!;
    expect(pill.className).not.toContain('self-view__ai--alert');
  });

  it('предупреждение — красная плашка с текстом и подсказки детектора предметов', () => {
    render(<LiveSelfView stream={null} viewers={[]} showVideo ai={{ active: true, code: 'phone', message: 'Обнаружен телефон (запрещённый предмет)', hints: ['cell phone 42%', 'book 30%'] }} />);
    const pill = screen.getByText('Обнаружен телефон (запрещённый предмет)').closest('.self-view__ai')!;
    expect(pill.className).toContain('self-view__ai--alert');
    expect(pill.getAttribute('aria-live')).toBe('assertive');
    expect(screen.getByText('cell phone 42% | book 30%')).toBeInTheDocument();
  });

  it('вне экзамена плашки нет', () => {
    const { container } = render(<LiveSelfView stream={null} viewers={[]} showVideo ai={null} />);
    expect(container.querySelector('.self-view__ai')).toBeNull();
  });
});
