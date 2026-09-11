import { describe, it, expect } from 'vitest';
import { buildQuestionPayload, emptyQuestion, questionToForm, validateQuestion, withType } from '../questions/questionModel';
import type { Question } from '../api';

const tf = { yes: 'Верно', no: 'Неверно' };

describe('questionModel — 10 типов вопросов (ТЗ §11, validate_question_config)', () => {
  it('single_choice: минимум 2 варианта и ровно один правильный', () => {
    const s = { ...emptyQuestion('single_choice', tf), text: 'Q', options: [{ id: null, text: 'A', is_correct: true }, { id: null, text: 'B', is_correct: true }] };
    expect(validateQuestion(s)).toBe('single_choice');
    const ok = { ...s, options: [{ id: null, text: 'A', is_correct: true }, { id: null, text: 'B', is_correct: false }] };
    expect(validateQuestion(ok)).toBeNull();
    const p = buildQuestionPayload(ok);
    expect(p.options).toEqual([{ id: null, text: 'A', is_correct: true }, { id: null, text: 'B', is_correct: false }]);
    expect(p.config).toEqual({});
  });

  it('multiple_choice / true_false', () => {
    const mc = { ...emptyQuestion('multiple_choice', tf), text: 'Q', options: [{ id: null, text: 'A', is_correct: false }, { id: null, text: 'B', is_correct: false }] };
    expect(validateQuestion(mc)).toBe('multiple_choice');
    const tfq = withType({ ...emptyQuestion('single_choice', tf), text: 'Q' }, 'true_false', tf);
    expect(tfq.options.map((o) => o.text)).toEqual(['Верно', 'Неверно']);
    expect(validateQuestion(tfq)).toBeNull();
  });

  it('short_text / essay / numeric config', () => {
    const st = { ...emptyQuestion('short_text', tf), text: 'Q', accepted_answers: 'UTC\n utc ', case_sensitive: false, max_length: '50' };
    expect(buildQuestionPayload(st).config).toEqual({ accepted_answers: ['UTC', 'utc'], case_sensitive: false, max_length: 50 });
    const es = { ...emptyQuestion('essay', tf), text: 'Q', min_words: '40' };
    expect(buildQuestionPayload(es).config).toEqual({ min_words: 40 });
    const nu = { ...emptyQuestion('numeric', tf), text: 'Q', numeric_answer: '', tolerance: '0' };
    expect(validateQuestion(nu)).toBe('numeric');
    const nu2 = { ...nu, numeric_answer: '5', tolerance: '0.5', unit: 'с' };
    expect(validateQuestion(nu2)).toBeNull();
    expect(buildQuestionPayload(nu2).config).toEqual({ answer: 5, tolerance: 0.5, unit: 'с' });
    expect(validateQuestion({ ...nu2, tolerance: '-1' })).toBe('numeric_tolerance');
  });

  it('matching / ordering / fill_in_the_blank / file_upload', () => {
    const m = { ...emptyQuestion('matching', tf), text: 'Q', pairs: [{ left: 'MySQL', right: 'данные' }, { left: '', right: '' }] };
    expect(validateQuestion(m)).toBe('matching');
    const m2 = { ...m, pairs: [...m.pairs, { left: 'MinIO', right: 'evidence' }] };
    expect(buildQuestionPayload(m2).config).toEqual({ pairs: [{ left: 'MySQL', right: 'данные' }, { left: 'MinIO', right: 'evidence' }] });
    const o = { ...emptyQuestion('ordering', tf), text: 'Q', items: ['a', '', 'b'] };
    expect(buildQuestionPayload(o).config).toEqual({ items: ['a', 'b'] });
    expect(validateQuestion({ ...o, items: ['a'] })).toBe('ordering');
    const b = { ...emptyQuestion('fill_in_the_blank', tf), text: 'Q', blanks: [{ key: 'b1', accepted: 'Balanced\nbalanced' }], case_sensitive: false };
    expect(buildQuestionPayload(b).config).toEqual({ blanks: [{ key: 'b1', accepted: ['Balanced', 'balanced'] }], case_sensitive: false });
    expect(validateQuestion({ ...b, blanks: [{ key: 'b1', accepted: '' }] })).toBe('fill_in_the_blank');
    const f = { ...emptyQuestion('file_upload', tf), text: 'Q', allowed_extensions: 'PDF, .png jpg', max_size_mb: '10' };
    expect(buildQuestionPayload(f).config).toEqual({ allowed_extensions: ['pdf', 'png', 'jpg'], max_size_mb: 10 });
  });

  it('questionToForm → buildQuestionPayload сохраняет теги, баллы и варианты', () => {
    const q: Question = {
      id: 'q1', bank_id: 'b', question_type: 'multiple_choice', text: 'T', explanation: 'E', category: 'C', tags: ['demo', 'x'], difficulty: 2, default_points: 2.5, config: null, media_file_id: null, media_url: null, version: 1, is_active: true, created_by: null, stats: null,
      options: [{ id: 'o2', text: 'B', is_correct: true, order_index: 1, match_key: null, payload: null }, { id: 'o1', text: 'A', is_correct: false, order_index: 0, match_key: null, payload: null }],
      created_at: '', updated_at: '',
    };
    const p = buildQuestionPayload(questionToForm(q));
    expect(p.tags).toEqual(['demo', 'x']);
    expect(p.default_points).toBe(2.5);
    expect(p.options.map((o) => o.id)).toEqual(['o1', 'o2']);
    expect(p.explanation).toBe('E');
  });

  it('пустой текст и нулевые баллы отклоняются', () => {
    expect(validateQuestion(emptyQuestion('essay', tf))).toBe('text');
    expect(validateQuestion({ ...emptyQuestion('essay', tf), text: 'x', default_points: '0' })).toBe('points');
  });
});
