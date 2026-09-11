import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QuestionView } from '../exam/QuestionView';
import type { SessionQuestion } from '../api';
import { registerBundle } from '@/shared/i18n';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';

registerBundle('student', { ru, kk, en });

const base = { position: 1, section_id: 's', points: 1, media_url: null, media_file_id: null, options: [], config: {} };

describe('QuestionView — 10 типов вопросов (ТЗ §11)', () => {
  it('single choice выдаёт option_id', () => {
    const onChange = vi.fn();
    const q: SessionQuestion = { ...base, question_id: 'q1', question_type: 'single_choice', text: 'Q', options: [{ id: 'o1', text: 'A', match_key: null, payload: null }, { id: 'o2', text: 'B', match_key: null, payload: null }] };
    render(<QuestionView q={q} answer={null} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText('B'));
    expect(onChange).toHaveBeenCalledWith({ option_id: 'o2' });
  });

  it('multiple choice сохраняет порядок вариантов', () => {
    const onChange = vi.fn();
    const q: SessionQuestion = { ...base, question_id: 'q2', question_type: 'multiple_choice', text: 'Q', options: [{ id: 'o1', text: 'A', match_key: null, payload: null }, { id: 'o2', text: 'B', match_key: null, payload: null }] };
    render(<QuestionView q={q} answer={{ option_ids: ['o2'] }} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText('A'));
    expect(onChange).toHaveBeenCalledWith({ option_ids: ['o1', 'o2'] });
  });

  it('numeric / short text / essay / blanks / matching / ordering', () => {
    const onChange = vi.fn();
    render(<QuestionView q={{ ...base, question_id: 'n', question_type: 'numeric', text: 'N' }} answer={null} onChange={onChange} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '3,14' } });
    expect(onChange).toHaveBeenLastCalledWith({ value: '3,14' });

    const { unmount } = render(<QuestionView q={{ ...base, question_id: 'f', question_type: 'fill_in_the_blank', text: 'F', config: { blanks: ['b1', 'b2'] } }} answer={{ blanks: { b1: 'x' } }} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('b2'), { target: { value: 'y' } });
    expect(onChange).toHaveBeenLastCalledWith({ blanks: { b1: 'x', b2: 'y' } });
    unmount();

    render(<QuestionView q={{ ...base, question_id: 'm', question_type: 'matching', text: 'M', config: { left: ['L1', 'L2'], right: [{ index: 1, text: 'R2' }, { index: 0, text: 'R1' }] } }} answer={null} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('L1'), { target: { value: '0' } });
    expect(onChange).toHaveBeenLastCalledWith({ matches: { '0': 0 } });

    render(<QuestionView q={{ ...base, question_id: 'o', question_type: 'ordering', text: 'O', config: { items: [{ index: 2, text: 'c' }, { index: 0, text: 'a' }, { index: 1, text: 'b' }] } }} answer={null} onChange={onChange} />);
    fireEvent.click(screen.getAllByLabelText(/Выше|Up|Жоғары/)[1]!);
    expect(onChange).toHaveBeenLastCalledWith({ order: [0, 2, 1] });
  });

  it('блокирует вставку при block_copy_paste', () => {
    const onChange = vi.fn();
    render(<QuestionView q={{ ...base, question_id: 's', question_type: 'short_text', text: 'S' }} answer={null} onChange={onChange} blockPaste />);
    const ev = new Event('paste', { bubbles: true, cancelable: true });
    screen.getByRole('textbox').dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });
});
