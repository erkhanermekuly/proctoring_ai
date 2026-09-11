/**
 * Ответы студента и правильные ответы человекочитаемым текстом (ТЗ §27).
 *
 * Ответы хранятся в JSON (`{ option_id }`, `{ matches }`, `{ order }` …) — это внутренний формат
 * хранения и оценивания. Студенту он ничего не говорит: идентификаторы вариантов и индексы
 * позиций нечитаемы. Здесь JSON разворачивается обратно в подписи вариантов и текст,
 * которые студент видел на экзамене.
 *
 * Возвращается список строк: одна строка — одна позиция ответа (вариант, пара, шаг порядка).
 * Пустой список означает «ответа нет» — вызывающий код показывает прочерк.
 */
import type { ResultQuestion } from './api';

type Dict = Record<string, unknown>;

function optionText(q: ResultQuestion, id: unknown): string | null {
  const found = q.options.find((o) => o.id === id);
  return found ? found.text : null;
}

/** Подписи для matching/ordering: индекс → текст, как их видел студент. */
function labels(q: ResultQuestion, key: 'right' | 'items'): Map<number, string> {
  const raw = (q.config[key] as { index: number; text: string }[] | undefined) ?? [];
  return new Map(raw.map((r) => [r.index, r.text]));
}

function nonEmpty(values: (string | null | undefined)[]): string[] {
  return values.filter((v): v is string => typeof v === 'string' && v.trim() !== '');
}

/** Ответ студента словами. */
export function formatAnswer(q: ResultQuestion): string[] {
  const a = (q.answer ?? {}) as Dict;
  switch (q.question_type) {
    case 'single_choice':
    case 'true_false':
      return nonEmpty([optionText(q, a.option_id)]);
    case 'multiple_choice':
      return nonEmpty(((a.option_ids as string[] | undefined) ?? []).map((id) => optionText(q, id)));
    case 'short_text':
    case 'essay':
      return nonEmpty([a.text as string | undefined]);
    case 'numeric': {
      const unit = (q.config.unit as string | undefined) ?? '';
      const v = a.value;
      return v === undefined || v === null || v === '' ? [] : [`${String(v)}${unit ? ` ${unit}` : ''}`];
    }
    case 'matching': {
      const left = (q.config.left as string[] | undefined) ?? [];
      const right = labels(q, 'right');
      const matches = (a.matches as Record<string, number> | undefined) ?? {};
      return nonEmpty(
        left.map((l, i) => {
          const picked = matches[String(i)];
          const text = picked === undefined || picked === null ? null : right.get(Number(picked));
          return text ? `${l} → ${text}` : null;
        }),
      );
    }
    case 'ordering': {
      const items = labels(q, 'items');
      const order = (a.order as number[] | undefined) ?? [];
      return nonEmpty(order.map((idx, pos) => (items.has(idx) ? `${pos + 1}. ${items.get(idx)}` : null)));
    }
    case 'fill_in_the_blank': {
      const vals = (a.blanks as Record<string, string> | undefined) ?? {};
      return nonEmpty(Object.entries(vals).map(([k, v]) => (v ? `${k}: ${v}` : null)));
    }
    case 'file_upload':
      return nonEmpty([a.filename as string | undefined]);
    default:
      return [];
  }
}

/**
 * Правильный ответ словами. Форма приходит из `grading.correct_answer_for`
 * и отличается от формы ответа студента, поэтому разбирается отдельно.
 */
export function formatCorrectAnswer(q: ResultQuestion): string[] {
  const c = (q.correct_answer ?? {}) as Dict;
  switch (q.question_type) {
    case 'single_choice':
    case 'true_false':
      return nonEmpty([optionText(q, c.option_id)]);
    case 'multiple_choice':
      return nonEmpty(((c.option_ids as string[] | undefined) ?? []).map((id) => optionText(q, id)));
    case 'short_text':
      return nonEmpty(((c.accepted as string[] | undefined) ?? []).map(String));
    case 'numeric': {
      const unit = (q.config.unit as string | undefined) ?? '';
      const tol = Number(c.tolerance ?? 0);
      if (c.value === undefined || c.value === null) return [];
      return [`${String(c.value)}${tol ? ` ± ${tol}` : ''}${unit ? ` ${unit}` : ''}`];
    }
    case 'matching':
      return nonEmpty(((c.pairs as { left: string; right: string }[] | undefined) ?? []).map((p) => `${p.left} → ${p.right}`));
    case 'ordering':
      return nonEmpty(((c.order as string[] | undefined) ?? []).map((text, i) => (text ? `${i + 1}. ${text}` : null)));
    case 'fill_in_the_blank': {
      const blanks = (c.blanks as Record<string, string[] | string> | undefined) ?? {};
      return nonEmpty(
        Object.entries(blanks).map(([k, v]) => {
          const variants = Array.isArray(v) ? v.join(' / ') : String(v ?? '');
          return variants ? `${k}: ${variants}` : null;
        }),
      );
    }
    default:
      // эссе и файлы проверяет человек — «правильного» ответа у них нет
      return [];
  }
}
