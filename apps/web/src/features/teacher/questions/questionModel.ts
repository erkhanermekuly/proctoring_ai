/**
 * Модель формы вопроса для 10 типов (ТЗ §11) и сборка payload по schemas/questions.py::validate_question_config.
 * Чистые функции — покрываются unit-тестами.
 */
import type { Question, QuestionInput, QuestionType } from '../api';

export interface OptionForm { id: string | null; text: string; is_correct: boolean }
export interface QuestionFormState {
  question_type: QuestionType; text: string; explanation: string; category: string; tags: string; difficulty: number; default_points: string; media_url: string; is_active: boolean;
  options: OptionForm[];
  accepted_answers: string; case_sensitive: boolean; max_length: string;
  min_words: string; max_words: string;
  numeric_answer: string; tolerance: string; unit: string;
  pairs: { left: string; right: string }[];
  items: string[];
  blanks: { key: string; accepted: string }[];
  allowed_extensions: string; max_size_mb: string;
}

export const CHOICE_TYPES: QuestionType[] = ['single_choice', 'multiple_choice', 'true_false'];

export function emptyQuestion(type: QuestionType = 'single_choice', tfLabels: { yes: string; no: string } = { yes: 'Верно', no: 'Неверно' }): QuestionFormState {
  return withType(
    {
      question_type: type, text: '', explanation: '', category: '', tags: '', difficulty: 3, default_points: '1', media_url: '', is_active: true,
      options: [], accepted_answers: '', case_sensitive: false, max_length: '', min_words: '', max_words: '', numeric_answer: '', tolerance: '0', unit: '',
      pairs: [{ left: '', right: '' }, { left: '', right: '' }], items: ['', ''], blanks: [{ key: 'b1', accepted: '' }], allowed_extensions: 'pdf, png, jpg', max_size_mb: '10',
    },
    type,
    tfLabels,
  );
}

/** Смена типа: подготавливает варианты ответов под тип, сохраняя остальное. */
export function withType(s: QuestionFormState, type: QuestionType, tfLabels: { yes: string; no: string } = { yes: 'Верно', no: 'Неверно' }): QuestionFormState {
  let options = s.options;
  if (type === 'true_false') options = [{ id: null, text: tfLabels.yes, is_correct: true }, { id: null, text: tfLabels.no, is_correct: false }];
  else if (type === 'single_choice' || type === 'multiple_choice') {
    if (options.length < 2) options = [{ id: null, text: '', is_correct: true }, { id: null, text: '', is_correct: false }];
    if (type === 'single_choice' && options.filter((o) => o.is_correct).length > 1) {
      const first = options.findIndex((o) => o.is_correct);
      options = options.map((o, i) => ({ ...o, is_correct: i === first }));
    }
  } else options = [];
  return { ...s, question_type: type, options };
}

export function questionToForm(q: Question): QuestionFormState {
  const c = q.config ?? {};
  const str = (v: unknown) => (v === undefined || v === null ? '' : String(v));
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
  return {
    question_type: q.question_type, text: q.text, explanation: q.explanation ?? '', category: q.category ?? '', tags: (q.tags ?? []).join(', '), difficulty: q.difficulty, default_points: String(q.default_points), media_url: q.media_url ?? '', is_active: q.is_active,
    options: [...q.options].sort((a, b) => a.order_index - b.order_index).map((o) => ({ id: o.id, text: o.text, is_correct: o.is_correct })),
    accepted_answers: list(c.accepted_answers).join('\n'), case_sensitive: !!c.case_sensitive, max_length: str(c.max_length),
    min_words: str(c.min_words), max_words: str(c.max_words),
    numeric_answer: str(c.answer), tolerance: str(c.tolerance ?? 0), unit: str(c.unit),
    pairs: Array.isArray(c.pairs) && c.pairs.length ? (c.pairs as { left: string; right: string }[]).map((p) => ({ left: str(p.left), right: str(p.right) })) : [{ left: '', right: '' }, { left: '', right: '' }],
    items: list(c.items).length ? list(c.items) : ['', ''],
    blanks: Array.isArray(c.blanks) && c.blanks.length ? (c.blanks as { key: string; accepted: string[] }[]).map((b) => ({ key: str(b.key), accepted: list(b.accepted).join('\n') })) : [{ key: 'b1', accepted: '' }],
    allowed_extensions: list(c.allowed_extensions).join(', '), max_size_mb: str(c.max_size_mb ?? 10),
  };
}

const lines = (v: string) => v.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
const csv = (v: string) => v.split(/[,\s]+/).map((x) => x.trim().replace(/^\./, '').toLowerCase()).filter(Boolean);
const num = (v: string): number | null => (v.trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Валидация; возвращает ключ teacher:questions.errors.* или null. */
export function validateQuestion(s: QuestionFormState): string | null {
  if (!s.text.trim()) return 'text';
  if (!(Number(s.default_points) > 0)) return 'points';
  const opts = s.options.filter((o) => o.text.trim());
  const correct = opts.filter((o) => o.is_correct);
  switch (s.question_type) {
    case 'single_choice':
      return opts.length < 2 || correct.length !== 1 ? 'single_choice' : null;
    case 'multiple_choice':
      return opts.length < 2 || correct.length < 1 ? 'multiple_choice' : null;
    case 'true_false':
      return opts.length !== 2 || correct.length !== 1 ? 'true_false' : null;
    case 'short_text':
      return null;
    case 'essay':
      return s.min_words && Number(s.min_words) < 0 ? 'essay' : null;
    case 'numeric':
      if (num(s.numeric_answer) === null) return 'numeric';
      return (num(s.tolerance) ?? 0) < 0 ? 'numeric_tolerance' : null;
    case 'matching':
      return s.pairs.filter((p) => p.left.trim() && p.right.trim()).length < 2 ? 'matching' : null;
    case 'ordering':
      return s.items.filter((i) => i.trim()).length < 2 ? 'ordering' : null;
    case 'fill_in_the_blank':
      return s.blanks.filter((b) => b.key.trim() && lines(b.accepted).length > 0).length === 0 ? 'fill_in_the_blank' : null;
    case 'file_upload':
      return null;
  }
}

/** Сборка config по типу (форматы — как в bootstrap.py::_demo_questions и validate_question_config). */
export function buildConfig(s: QuestionFormState): Record<string, unknown> {
  switch (s.question_type) {
    case 'short_text': {
      const cfg: Record<string, unknown> = { accepted_answers: lines(s.accepted_answers), case_sensitive: s.case_sensitive };
      if (num(s.max_length) !== null) cfg.max_length = num(s.max_length);
      return cfg;
    }
    case 'essay': {
      const cfg: Record<string, unknown> = {};
      if (num(s.min_words) !== null) cfg.min_words = num(s.min_words);
      if (num(s.max_words) !== null) cfg.max_words = num(s.max_words);
      return cfg;
    }
    case 'numeric': {
      const cfg: Record<string, unknown> = { answer: num(s.numeric_answer), tolerance: num(s.tolerance) ?? 0 };
      if (s.unit.trim()) cfg.unit = s.unit.trim();
      return cfg;
    }
    case 'matching':
      return { pairs: s.pairs.filter((p) => p.left.trim() && p.right.trim()).map((p) => ({ left: p.left.trim(), right: p.right.trim() })) };
    case 'ordering':
      return { items: s.items.map((i) => i.trim()).filter(Boolean) };
    case 'fill_in_the_blank':
      return { blanks: s.blanks.filter((b) => b.key.trim()).map((b) => ({ key: b.key.trim(), accepted: lines(b.accepted) })), case_sensitive: s.case_sensitive };
    case 'file_upload':
      return { allowed_extensions: csv(s.allowed_extensions), max_size_mb: num(s.max_size_mb) ?? 10 };
    default:
      return {};
  }
}

export function buildQuestionPayload(s: QuestionFormState): QuestionInput {
  const choice = CHOICE_TYPES.includes(s.question_type);
  return {
    question_type: s.question_type, text: s.text.trim(), explanation: s.explanation.trim() || null, category: s.category.trim() || null,
    tags: s.tags.split(',').map((x) => x.trim()).filter(Boolean), difficulty: s.difficulty, default_points: Number(s.default_points), config: buildConfig(s), media_url: s.media_url.trim() || null,
    options: choice ? s.options.filter((o) => o.text.trim()).map((o) => ({ id: o.id, text: o.text.trim(), is_correct: o.is_correct })) : [],
    is_active: s.is_active,
  };
}
