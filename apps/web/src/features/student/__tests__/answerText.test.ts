import { describe, it, expect } from 'vitest';
import { formatAnswer, formatCorrectAnswer } from '../answerText';
import type { ResultQuestion } from '../api';

function q(patch: Partial<ResultQuestion>): ResultQuestion {
  return {
    question_id: 'q1', position: 1, question_type: 'single_choice', text: 'Вопрос', max_points: 1,
    options: [], config: {}, answer: null, auto_score: null, manual_score: null, score: null,
    grading_status: 'AUTO_GRADED', grader_comment: null, correct_answer: null, explanation: null,
    ...patch,
  };
}

describe('Ответы студента человекочитаемым текстом (ТЗ §27)', () => {
  it('одиночный выбор: id варианта разворачивается в его подпись', () => {
    const question = q({
      options: [{ id: 'o1', text: 'Астана' }, { id: 'o2', text: 'Алматы' }],
      answer: { option_id: 'o2' },
      correct_answer: { option_id: 'o1' },
    });
    expect(formatAnswer(question)).toEqual(['Алматы']);
    expect(formatCorrectAnswer(question)).toEqual(['Астана']);
  });

  it('множественный выбор: список подписей, а не массив id', () => {
    const question = q({
      question_type: 'multiple_choice',
      options: [{ id: 'a', text: 'Первый' }, { id: 'b', text: 'Второй' }, { id: 'c', text: 'Третий' }],
      answer: { option_ids: ['a', 'c'] },
      correct_answer: { option_ids: ['a', 'b'] },
    });
    expect(formatAnswer(question)).toEqual(['Первый', 'Третий']);
    expect(formatCorrectAnswer(question)).toEqual(['Первый', 'Второй']);
  });

  it('короткий текст: ответ как есть, эталон — все принимаемые варианты', () => {
    const question = q({ question_type: 'short_text', answer: { text: 'кыска' }, correct_answer: { accepted: ['UTC', 'utc'] } });
    expect(formatAnswer(question)).toEqual(['кыска']);
    expect(formatCorrectAnswer(question)).toEqual(['UTC', 'utc']);
  });

  it('число: единица измерения и допуск', () => {
    const question = q({ question_type: 'numeric', config: { unit: 'мс' }, answer: { value: 42 }, correct_answer: { value: 40, tolerance: 2 } });
    expect(formatAnswer(question)).toEqual(['42 мс']);
    expect(formatCorrectAnswer(question)).toEqual(['40 ± 2 мс']);
  });

  it('соответствие: индексы превращаются в пары подписей', () => {
    const question = q({
      question_type: 'matching',
      config: { left: ['Казахстан', 'Кыргызстан'], right: [{ index: 0, text: 'Астана' }, { index: 1, text: 'Бишкек' }] },
      answer: { matches: { '0': 0, '1': 1 } },
      correct_answer: { pairs: [{ left: 'Казахстан', right: 'Астана' }] },
    });
    expect(formatAnswer(question)).toEqual(['Казахстан → Астана', 'Кыргызстан → Бишкек']);
    expect(formatCorrectAnswer(question)).toEqual(['Казахстан → Астана']);
  });

  it('порядок: нумерация по позиции, а не по индексу элемента', () => {
    const question = q({
      question_type: 'ordering',
      config: { items: [{ index: 0, text: 'Раз' }, { index: 1, text: 'Два' }] },
      answer: { order: [1, 0] },
      correct_answer: { order: ['Раз', 'Два'] },
    });
    expect(formatAnswer(question)).toEqual(['1. Два', '2. Раз']);
    expect(formatCorrectAnswer(question)).toEqual(['1. Раз', '2. Два']);
  });

  it('пропуски: ключ и значение, эталон — варианты через слэш', () => {
    const question = q({
      question_type: 'fill_in_the_blank',
      answer: { blanks: { a: 'один', b: '' } },
      correct_answer: { blanks: { a: ['один', '1'] } },
    });
    expect(formatAnswer(question)).toEqual(['a: один']);
    expect(formatCorrectAnswer(question)).toEqual(['a: один / 1']);
  });

  it('файл: имя загруженного файла', () => {
    expect(formatAnswer(q({ question_type: 'file_upload', answer: { filename: 'схема.pdf', media_id: 'm1' } }))).toEqual(['схема.pdf']);
  });

  it('пустой ответ даёт пустой список — страница покажет подсказку', () => {
    expect(formatAnswer(q({ answer: null }))).toEqual([]);
    expect(formatAnswer(q({ question_type: 'essay', answer: { text: '   ' } }))).toEqual([]);
  });

  it('у эссе нет эталонного ответа: проверяет человек', () => {
    expect(formatCorrectAnswer(q({ question_type: 'essay', correct_answer: {} }))).toEqual([]);
  });

  it('ни при каких данных не возвращается JSON', () => {
    const question = q({ options: [{ id: 'o1', text: 'Астана' }], answer: { option_id: 'нет-такого' } });
    expect(formatAnswer(question)).toEqual([]);
  });
});
