/**
 * Редактор вопроса для всех 10 типов (ТЗ §11): текст, варианты/config по типу, категория, теги, сложность,
 * баллы, объяснение, media_url. Панель редактора работает рядом со списком вопросов и умеет показывать
 * предпросмотр «как видит студент».
 */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { teacherApi, QUESTION_TYPES, type Bank, type Question, type QuestionInput, type QuestionType } from '../api';
import { Checkbox, ErrorAlert } from '../common';
import { buildQuestionPayload, CHOICE_TYPES, emptyQuestion, questionToForm, validateQuestion, withType, type QuestionFormState } from './questionModel';
import { QuestionPreview } from './QuestionPreview';
import { Card } from '@/shared/ui/Card';
import { Tabs } from '@/shared/ui/Tabs';
import { Button } from '@/shared/ui/Button';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';

/**
 * `onCreate` — своя отправка нового вопроса (вкладка «Вопросы» экзамена: POST /exams/{id}/questions); без него
 * вопрос создаётся в `bank`. Правка существующего вопроса всегда идёт через PATCH /questions/{id}.
 */
export function QuestionEditor({
  bank,
  question,
  initialType,
  onClose,
  onSaved,
  onCreate,
  headerActions,
}: {
  bank?: Bank | null;
  question: Question | null;
  initialType?: QuestionType;
  onClose: () => void;
  onSaved?: (q: Question) => void;
  onCreate?: (payload: QuestionInput) => Promise<void>;
  headerActions?: ReactNode;
}) {
  const { t } = useTranslation(['teacher', 'common']);
  const [view, setView] = useState<'edit' | 'preview'>('edit');
  const tf = { yes: t('questions.tfTrue'), no: t('questions.tfFalse') };
  const [s, setS] = useState<QuestionFormState>(() => (question ? questionToForm(question) : emptyQuestion(initialType ?? 'single_choice', tf)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [vErr, setVErr] = useState<string | null>(null);
  const set = <K extends keyof QuestionFormState>(k: K, v: QuestionFormState[K]) => setS((p) => ({ ...p, [k]: v }));
  const setOpt = (i: number, patch: Partial<QuestionFormState['options'][number]>) =>
    setS((p) => ({ ...p, options: p.options.map((o, j) => (j === i ? { ...o, ...patch } : s.question_type !== 'multiple_choice' && patch.is_correct ? { ...o, is_correct: false } : o)) }));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const v = validateQuestion(s);
    setVErr(v);
    if (v) return;
    setBusy(true);
    setError(null);
    try {
      const payload = buildQuestionPayload(s);
      if (question) {
        const patch: Partial<typeof payload> = { ...payload };
        delete patch.question_type;
        onSaved?.(await teacherApi.updateQuestion(question.id, patch));
      } else if (onCreate) await onCreate(payload);
      else if (bank) onSaved?.(await teacherApi.createQuestion(bank.id, payload));
    } catch (ex) {
      setError(ex);
    } finally {
      setBusy(false);
    }
  }

  const list = <T,>(arr: T[], i: number, v: T) => arr.map((x, j) => (j === i ? v : x));
  const drop = <T,>(arr: T[], i: number) => arr.filter((_, j) => j !== i);
  const move = <T,>(arr: T[], i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= arr.length) return arr;
    const next = [...arr];
    [next[i], next[j]] = [next[j]!, next[i]!];
    return next;
  };

  return (
    <Card
      icon="question"
      title={question ? t('questions.edit') : t('questions.create')}
      actions={
        <span className="row gap wrap">
          <Tabs tabs={[{ key: 'edit', label: t('common:common.edit') }, { key: 'preview', label: t('questions.preview') }]} value={view} onChange={(k) => setView(k as 'edit' | 'preview')} />
          {headerActions}
        </span>
      }
    >
      <form onSubmit={save} className="stack" id="question-form">
        {view === 'preview' && <QuestionPreview s={s} />}
        {view === 'edit' && (
          <>
        <div className="grid grid--2">
          <Field label={t('questions.type')} htmlFor="q-type" hint={question ? t('questions.typeLocked') : undefined}>
            <select id="q-type" value={s.question_type} disabled={!!question} onChange={(e) => setS((p) => withType(p, e.target.value as QuestionType, tf))}>
              {QUESTION_TYPES.map((qt) => (
                <option key={qt} value={qt}>
                  {t(`questionTypes.${qt}`)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('questions.category')} htmlFor="q-cat">
            <input id="q-cat" list="q-cat-list" value={s.category} onChange={(e) => set('category', e.target.value)} maxLength={128} />
            <datalist id="q-cat-list">{(bank?.categories ?? []).map((c) => <option key={c} value={c} />)}</datalist>
          </Field>
        </div>
        <p className="muted small">{t(`questionTypeHints.${s.question_type}`)}</p>
        <Field label={t('questions.text')} htmlFor="q-text" required>
          <textarea id="q-text" rows={3} value={s.text} onChange={(e) => set('text', e.target.value)} />
        </Field>
        <Field label={t('questions.mediaUrl')} htmlFor="q-media" hint={t('questions.mediaUrlHint')}>
          <input id="q-media" value={s.media_url} onChange={(e) => set('media_url', e.target.value)} />
        </Field>

        {CHOICE_TYPES.includes(s.question_type) && (
          <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="field__label">{t('questions.options')}</legend>
            {s.options.map((o, i) => (
              <div key={i} className="row gap wrap">
                <label className="row gap small" title={t('questions.correct')}>
                  <input type={s.question_type === 'multiple_choice' ? 'checkbox' : 'radio'} name="correct" checked={o.is_correct} onChange={(e) => setOpt(i, { is_correct: s.question_type === 'multiple_choice' ? e.target.checked : true })} aria-label={t('questions.correctN', { n: i + 1 })} />
                </label>
                <input value={o.text} onChange={(e) => setOpt(i, { text: e.target.value })} aria-label={t('questions.optionN', { n: i + 1 })} style={{ flex: 1, minWidth: 200 }} />
                {s.question_type !== 'true_false' && (
                  <Button size="sm" variant="ghost" onClick={() => set('options', drop(s.options, i))} disabled={s.options.length <= 2} aria-label={t('common:common.delete')}>
                    ×
                  </Button>
                )}
              </div>
            ))}
            {s.question_type !== 'true_false' && (
              <Button size="sm" onClick={() => set('options', [...s.options, { id: null, text: '', is_correct: false }])}>
                {t('questions.addOption')}
              </Button>
            )}
          </fieldset>
        )}

        {s.question_type === 'short_text' && (
          <div className="grid grid--2">
            <Field label={t('questions.acceptedAnswers')} htmlFor="q-acc" hint={t('questions.acceptedHint')}>
              <textarea id="q-acc" rows={3} value={s.accepted_answers} onChange={(e) => set('accepted_answers', e.target.value)} />
            </Field>
            <div className="stack">
              <Field label={t('questions.maxLength')} htmlFor="q-maxlen">
                <input id="q-maxlen" type="number" min={1} value={s.max_length} onChange={(e) => set('max_length', e.target.value)} />
              </Field>
              <Checkbox checked={s.case_sensitive} onChange={(v) => set('case_sensitive', v)} label={t('questions.caseSensitive')} />
            </div>
          </div>
        )}
        {s.question_type === 'essay' && (
          <div className="grid grid--2">
            <Field label={t('questions.minWords')} htmlFor="q-minw">
              <input id="q-minw" type="number" min={0} value={s.min_words} onChange={(e) => set('min_words', e.target.value)} />
            </Field>
            <Field label={t('questions.maxWords')} htmlFor="q-maxw">
              <input id="q-maxw" type="number" min={0} value={s.max_words} onChange={(e) => set('max_words', e.target.value)} />
            </Field>
          </div>
        )}
        {s.question_type === 'numeric' && (
          <div className="grid grid--3">
            <Field label={t('questions.numericAnswer')} htmlFor="q-num" required>
              <input id="q-num" inputMode="decimal" value={s.numeric_answer} onChange={(e) => set('numeric_answer', e.target.value)} />
            </Field>
            <Field label={t('questions.tolerance')} htmlFor="q-tol">
              <input id="q-tol" inputMode="decimal" value={s.tolerance} onChange={(e) => set('tolerance', e.target.value)} />
            </Field>
            <Field label={t('questions.unit')} htmlFor="q-unit">
              <input id="q-unit" value={s.unit} onChange={(e) => set('unit', e.target.value)} />
            </Field>
          </div>
        )}
        {s.question_type === 'matching' && (
          <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="field__label">{t('questions.pairs')}</legend>
            {s.pairs.map((p, i) => (
              <div key={i} className="row gap wrap">
                <input value={p.left} onChange={(e) => set('pairs', list(s.pairs, i, { ...p, left: e.target.value }))} aria-label={t('questions.pairLeft', { n: i + 1 })} placeholder={t('questions.pairLeft', { n: i + 1 })} style={{ flex: 1, minWidth: 160 }} />
                <span aria-hidden="true">→</span>
                <input value={p.right} onChange={(e) => set('pairs', list(s.pairs, i, { ...p, right: e.target.value }))} aria-label={t('questions.pairRight', { n: i + 1 })} placeholder={t('questions.pairRight', { n: i + 1 })} style={{ flex: 1, minWidth: 160 }} />
                <Button size="sm" variant="ghost" onClick={() => set('pairs', drop(s.pairs, i))} disabled={s.pairs.length <= 2} aria-label={t('common:common.delete')}>
                  ×
                </Button>
              </div>
            ))}
            <Button size="sm" onClick={() => set('pairs', [...s.pairs, { left: '', right: '' }])}>
              {t('questions.addPair')}
            </Button>
          </fieldset>
        )}
        {s.question_type === 'ordering' && (
          <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="field__label">{t('questions.orderingItems')}</legend>
            {s.items.map((it, i) => (
              <div key={i} className="row gap wrap">
                <span className="muted small">{i + 1}.</span>
                <input value={it} onChange={(e) => set('items', list(s.items, i, e.target.value))} aria-label={t('questions.itemN', { n: i + 1 })} style={{ flex: 1, minWidth: 200 }} />
                <Button size="sm" onClick={() => set('items', move(s.items, i, -1))} disabled={i === 0} aria-label={t('questions.up')}>
                  ↑
                </Button>
                <Button size="sm" onClick={() => set('items', move(s.items, i, 1))} disabled={i === s.items.length - 1} aria-label={t('questions.down')}>
                  ↓
                </Button>
                <Button size="sm" variant="ghost" onClick={() => set('items', drop(s.items, i))} disabled={s.items.length <= 2} aria-label={t('common:common.delete')}>
                  ×
                </Button>
              </div>
            ))}
            <Button size="sm" onClick={() => set('items', [...s.items, ''])}>
              {t('questions.addItem')}
            </Button>
          </fieldset>
        )}
        {s.question_type === 'fill_in_the_blank' && (
          <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="field__label">{t('questions.blanks')}</legend>
            <p className="muted small">{t('questions.blanksHint')}</p>
            {s.blanks.map((b, i) => (
              <div key={i} className="row gap wrap" style={{ alignItems: 'flex-start' }}>
                <input value={b.key} onChange={(e) => set('blanks', list(s.blanks, i, { ...b, key: e.target.value }))} aria-label={t('questions.blankKey', { n: i + 1 })} placeholder={t('questions.blankKey', { n: i + 1 })} style={{ maxWidth: 140 }} />
                <textarea rows={2} value={b.accepted} onChange={(e) => set('blanks', list(s.blanks, i, { ...b, accepted: e.target.value }))} aria-label={t('questions.blankAccepted', { n: i + 1 })} placeholder={t('questions.acceptedHint')} style={{ flex: 1, minWidth: 200, minHeight: 48 }} />
                <Button size="sm" variant="ghost" onClick={() => set('blanks', drop(s.blanks, i))} disabled={s.blanks.length <= 1} aria-label={t('common:common.delete')}>
                  ×
                </Button>
              </div>
            ))}
            <div className="row gap wrap">
              <Button size="sm" onClick={() => set('blanks', [...s.blanks, { key: `b${s.blanks.length + 1}`, accepted: '' }])}>
                {t('questions.addBlank')}
              </Button>
              <Checkbox checked={s.case_sensitive} onChange={(v) => set('case_sensitive', v)} label={t('questions.caseSensitive')} />
            </div>
          </fieldset>
        )}
        {s.question_type === 'file_upload' && (
          <div className="grid grid--2">
            <Field label={t('questions.allowedExtensions')} htmlFor="q-ext" hint={t('questions.allowedExtensionsHint')}>
              <input id="q-ext" value={s.allowed_extensions} onChange={(e) => set('allowed_extensions', e.target.value)} />
            </Field>
            <Field label={t('questions.maxSizeMb')} htmlFor="q-mb">
              <input id="q-mb" type="number" min={1} max={500} value={s.max_size_mb} onChange={(e) => set('max_size_mb', e.target.value)} />
            </Field>
          </div>
        )}

        <div className="grid grid--3">
          <Field label={t('questions.difficulty')} htmlFor="q-diff">
            <select id="q-diff" value={s.difficulty} onChange={(e) => set('difficulty', Number(e.target.value))}>
              {[1, 2, 3, 4, 5].map((d) => (
                <option key={d} value={d}>
                  {d} — {t(`questions.difficultyLevels.${d}`)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('questions.points')} htmlFor="q-pts" required>
            <input id="q-pts" type="number" min={0.5} step="0.5" value={s.default_points} onChange={(e) => set('default_points', e.target.value)} />
          </Field>
          <Field label={t('questions.tags')} htmlFor="q-tags" hint={t('questions.tagsHint')}>
            <input id="q-tags" value={s.tags} onChange={(e) => set('tags', e.target.value)} />
          </Field>
        </div>
        <Field label={t('questions.explanation')} htmlFor="q-expl" hint={t('questions.explanationHint')}>
          <textarea id="q-expl" rows={2} value={s.explanation} onChange={(e) => set('explanation', e.target.value)} />
        </Field>
        {question && <Checkbox checked={s.is_active} onChange={(v) => set('is_active', v)} label={t('questions.isActive')} />}
          </>
        )}
        {vErr && <Alert kind="warning" title={t(`questions.errors.${vErr}`)} />}
        <ErrorAlert error={error} onClose={() => setError(null)} />
        <div className="row gap wrap">
          <Button type="submit" variant="primary" icon="check" loading={busy}>
            {t('common:common.save')}
          </Button>
          <Button type="button" onClick={onClose}>
            {t('common:common.cancel')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
