/**
 * Вопросы экзамена (ТЗ §8, §11). Основной путь — «Добавить вопрос»: тот же редактор всех 10 типов, вопрос сразу
 * попадает в экзамен (собственный банк экзамена и секция «Вопросы» создаются автоматически, POST /exams/{id}/questions).
 * Банки и секции — дополнительная возможность: взять вопросы из общего банка, случайная выборка, перемешивание, баллы.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { teacherApi, type Bank, type Exam, type Question, type Section, type SectionInput } from '../api';
import { Checkbox, ConfirmDialog, ErrorAlert, numOrNull, PickList, useHas } from '../common';
import { QuestionEditor } from '../questions/QuestionEditor';
import { useApi } from '@/shared/hooks/useApi';
import { Card, EmptyState } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Table } from '@/shared/ui/Table';
import { Modal } from '@/shared/ui/Modal';
import { Field } from '@/shared/ui/Field';
import { Spinner } from '@/shared/ui/Spinner';
import { useToast } from '@/shared/ui/Toast';

/** Что открыто в редакторе: новый вопрос (в секцию или в экзамен) либо правка существующего. */
type EditorState = { mode: 'new'; sectionId: string | null; seq: number } | { mode: 'edit'; question: Question };

export function SectionsTab({ exam, onChange }: { exam: Exam; onChange: (e: Exam) => void }) {
  const { t } = useTranslation(['teacher', 'common']);
  const has = useHas();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const canEdit = has('exams:write') && exam.status !== 'ARCHIVED';
  const canCreate = canEdit && has('questions:write');
  const { data: banks, reload: reloadBanks } = useApi(() => teacherApi.banks(), []);
  const [editing, setEditing] = useState<Section | 'new' | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [del, setDel] = useState<Section | null>(null);
  const [remove, setRemove] = useState<{ section: Section; questionId: string; text: string } | null>(null);
  const [openError, setOpenError] = useState<unknown>(null);
  const bankTitle = (id: string | null) => banks?.find((b) => b.id === id)?.title ?? '—';
  const ownBank = banks?.find((b) => b.exam_id === exam.id) ?? null;

  const addQuestion = (sectionId: string | null = null) => setEditor({ mode: 'new', sectionId, seq: Date.now() });

  // «Путь к экзамену» → «Добавить вопросы» открывает редактор сразу (?tab=questions&add=1)
  useEffect(() => {
    if (params.get('add') === '1' && canCreate) {
      addQuestion();
      const next = new URLSearchParams(params);
      next.delete('add');
      setParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, canCreate]);

  async function openQuestion(questionId: string) {
    setOpenError(null);
    try {
      setEditor({ mode: 'edit', question: await teacherApi.question(questionId) });
    } catch (e) {
      setOpenError(e);
    }
  }

  async function refreshExam() {
    onChange(await teacherApi.exam(exam.id));
  }

  return (
    <div className="stack">
      <div className="row gap wrap between">
        <span className="muted small">{t('sections.summary', { n: exam.question_count, score: exam.max_score })}</span>
        {canEdit && (
          <span className="row gap wrap">
            {canCreate && (
              <Button variant="primary" icon="plus" onClick={() => addQuestion()}>
                {t('sections.addQuestion')}
              </Button>
            )}
            <Button icon="question" onClick={() => setEditing('new')} title={t('sections.fromBankHint')}>
              {t('sections.fromBank')}
            </Button>
          </span>
        )}
      </div>

      {editor && (
        <QuestionEditor
          key={editor.mode === 'new' ? `new-${editor.seq}` : editor.question.id}
          bank={ownBank}
          question={editor.mode === 'edit' ? editor.question : null}
          onClose={() => setEditor(null)}
          onCreate={async (payload) => {
            if (editor.mode !== 'new') return;
            onChange(await teacherApi.addExamQuestion(exam.id, { ...payload, section_id: editor.sectionId }));
            void reloadBanks();
            toast.success(t('sections.questionAdded'), t('sections.questionAddedHint'));
            setEditor({ mode: 'new', sectionId: editor.sectionId, seq: Date.now() }); // чистая форма для следующего вопроса
          }}
          onSaved={async () => {
            await refreshExam();
            setEditor(null);
            toast.success(t('questions.saved'));
          }}
        />
      )}
      <ErrorAlert error={openError} onClose={() => setOpenError(null)} />

      {exam.sections.length === 0 && !editor && (
        <EmptyState title={t('sections.emptyQuick')}>
          <div className="stack stack--tight" style={{ alignItems: 'center' }}>
            <span>{t('sections.emptyQuickHint')}</span>
            {canCreate && (
              <Button variant="primary" icon="plus" onClick={() => addQuestion()}>
                {t('sections.addQuestion')}
              </Button>
            )}
            <span className="small muted">{t('sections.advancedHint')}</span>
          </div>
        </EmptyState>
      )}
      {exam.sections.map((s) => (
        <Card
          key={s.id}
          icon="question"
          title={
            <span className="row gap wrap">
              {exam.sections.length > 1 ? `${s.order_index + 1}. ` : ''}
              {s.title}
              {s.random_count ? <Badge tone="info">{t('sections.random', { n: s.random_count })}</Badge> : null}
              {s.shuffle_questions ? <Badge tone="neutral">{t('sections.shuffle')}</Badge> : null}
              {s.points_override ? <Badge tone="neutral">{t('sections.pointsOverride', { p: s.points_override })}</Badge> : null}
            </span>
          }
          actions={
            canEdit && (
              <>
                {canCreate && exam.sections.length > 1 && (
                  <Button size="sm" variant="primary" icon="plus" onClick={() => addQuestion(s.id)}>
                    {t('sections.addQuestion')}
                  </Button>
                )}
                <Button size="sm" icon="edit" onClick={() => setEditing(s)}>
                  {t('sections.settings')}
                </Button>
                <Button size="sm" variant="danger" icon="trash" onClick={() => setDel(s)} aria-label={t('sections.deleteTitle')}>
                  {t('sections.deleteShort')}
                </Button>
              </>
            )
          }
        >
          {s.bank_id !== ownBank?.id && (
            <p className="muted small">
              {t('sections.bank')}: {bankTitle(s.bank_id)} · {t('sections.count', { n: s.questions.length })}
            </p>
          )}
          <Table
            rows={s.questions}
            caption={s.title}
            empty={t('sections.noQuestionsInSection')}
            columns={[
              { key: 'n', title: '#', render: (q) => String(q.order_index + 1), width: '3rem' },
              { key: 'text', title: t('questions.text'), render: (q) => q.text },
              { key: 'type', title: t('questions.type'), render: (q) => t(`questionTypes.${q.question_type}`, { defaultValue: q.question_type }) },
              { key: 'points', title: t('questions.points'), render: (q) => (q.points ?? s.points_override ?? q.default_points ?? '—').toString(), align: 'right' },
              ...(canEdit
                ? [
                    {
                      key: 'actions',
                      title: '',
                      align: 'right' as const,
                      render: (q: Section['questions'][number]) => (
                        <span className="row gap-sm" style={{ justifyContent: 'flex-end' }}>
                          {canCreate && (
                            <Button size="sm" icon="edit" onClick={() => void openQuestion(q.question_id)} aria-label={t('sections.editQuestion')}>
                              {t('sections.editShort')}
                            </Button>
                          )}
                          <Button size="sm" variant="ghost" icon="trash" onClick={() => setRemove({ section: s, questionId: q.question_id, text: q.text })} aria-label={t('sections.removeQuestion')}>
                            {t('sections.removeShort')}
                          </Button>
                        </span>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        </Card>
      ))}
      {editing && (
        <SectionDialog
          exam={exam}
          section={editing === 'new' ? null : editing}
          banks={banks ?? []}
          onClose={() => setEditing(null)}
          onSaved={(e) => {
            onChange(e);
            setEditing(null);
            toast.success(t('sections.saved'));
          }}
        />
      )}
      <ConfirmDialog
        open={!!del}
        title={t('sections.deleteTitle')}
        text={del?.title}
        danger
        onClose={() => setDel(null)}
        onConfirm={async () => {
          if (!del) return;
          onChange(await teacherApi.deleteSection(exam.id, del.id));
          toast.success(t('sections.deleted'));
        }}
      />
      <ConfirmDialog
        open={!!remove}
        title={t('sections.removeTitle')}
        text={remove?.text}
        danger
        onClose={() => setRemove(null)}
        onConfirm={async () => {
          if (!remove) return;
          onChange(await teacherApi.removeExamQuestion(exam.id, remove.section.id, remove.questionId));
          toast.success(t('sections.removed'));
        }}
      />
    </div>
  );
}

interface Picked { question_id: string; text: string; question_type: string; points: string }

function SectionDialog({ exam, section, banks, onClose, onSaved }: { exam: Exam; section: Section | null; banks: Bank[]; onClose: () => void; onSaved: (e: Exam) => void }) {
  const { t } = useTranslation(['teacher', 'common']);
  const [title, setTitle] = useState(section?.title ?? '');
  const [bankId, setBankId] = useState(section?.bank_id ?? banks[0]?.id ?? '');
  const [randomCount, setRandomCount] = useState(section?.random_count ? String(section.random_count) : '');
  const [shuffle, setShuffle] = useState<boolean>(section?.shuffle_questions ?? false);
  const [pointsOverride, setPointsOverride] = useState(section?.points_override ? String(section.points_override) : '');
  const [picked, setPicked] = useState<Map<string, Picked>>(() => new Map((section?.questions ?? []).map((q) => [q.question_id, { question_id: q.question_id, text: q.text, question_type: q.question_type, points: q.points !== null ? String(q.points) : '' }])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const { data: bankQuestions, loading } = useApi(() => (bankId ? teacherApi.questions(bankId, { page_size: 500 }) : Promise.resolve(null)), [bankId]);
  const items = useMemo(() => (bankQuestions?.items ?? []).map((q) => ({ id: q.id, label: q.text, hint: `${t(`questionTypes.${q.question_type}`)} · ${t('questions.difficultyShort')} ${q.difficulty} · ${q.default_points} ${t('questions.pointsShort')}` })), [bankQuestions, t]);
  const selected = new Set(picked.keys());
  const toggle = (id: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Map(prev);
      if (on) {
        const q = bankQuestions?.items.find((x) => x.id === id);
        next.set(id, { question_id: id, text: q?.text ?? id, question_type: q?.question_type ?? '', points: q ? String(q.default_points) : '' });
      } else next.delete(id);
      return next;
    });
  const setPoints = (id: string, v: string) =>
    setPicked((prev) => {
      const next = new Map(prev);
      const p = next.get(id);
      if (p) next.set(id, { ...p, points: v });
      return next;
    });

  async function save() {
    if (!title.trim()) {
      setError(new Error(t('sections.errors.title')));
      return;
    }
    setBusy(true);
    setError(null);
    const body: SectionInput = {
      title: title.trim(), bank_id: bankId || null, random_count: numOrNull(randomCount), shuffle_questions: shuffle, points_override: numOrNull(pointsOverride),
      questions: [...picked.values()].map((p) => ({ question_id: p.question_id, points: numOrNull(p.points) })),
    };
    try {
      onSaved(section ? await teacherApi.updateSection(exam.id, section.id, body) : await teacherApi.addSection(exam.id, body));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const foreign = [...picked.values()].filter((p) => !items.some((i) => i.id === p.question_id));
  return (
    <Modal
      open
      title={section ? t('sections.editTitle') : t('sections.add')}
      onClose={onClose}
      size="lg"
      footer={
        <>
          <Button onClick={onClose}>{t('common:common.cancel')}</Button>
          <Button variant="primary" loading={busy} onClick={save}>
            {t('common:common.save')}
          </Button>
        </>
      }
    >
      <div className="stack">
        <Field label={t('sections.title')} htmlFor="sec-title" required>
          <input id="sec-title" value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <div className="grid grid--3">
          <Field label={t('sections.bank')} htmlFor="sec-bank">
            <select id="sec-bank" value={bankId} onChange={(e) => setBankId(e.target.value)}>
              <option value="">—</option>
              {banks.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title} ({b.question_count})
                </option>
              ))}
            </select>
          </Field>
          <Field label={t('sections.randomCount')} htmlFor="sec-rnd" hint={t('sections.randomHint')}>
            <input id="sec-rnd" type="number" min={0} value={randomCount} onChange={(e) => setRandomCount(e.target.value)} />
          </Field>
          <Field label={t('sections.pointsOverrideLabel')} htmlFor="sec-pts" hint={t('sections.pointsOverrideHint')}>
            <input id="sec-pts" type="number" min={0} step="0.5" value={pointsOverride} onChange={(e) => setPointsOverride(e.target.value)} />
          </Field>
        </div>
        <Checkbox checked={shuffle} onChange={setShuffle} label={t('sections.shuffleLabel')} />
        <div>
          <div className="field__label">{t('sections.pickQuestions')}</div>
          {loading && <Spinner />}
          {!loading && (
            <PickList
              items={items}
              selected={selected}
              onToggle={toggle}
              placeholder={t('questions.searchPlaceholder')}
              maxHeight={320}
              renderExtra={(id) => (
                <label className="row gap small">
                  <span className="muted">{t('questions.pointsShort')}</span>
                  <input type="number" min={0} step="0.5" value={picked.get(id)?.points ?? ''} onChange={(e) => setPoints(id, e.target.value)} style={{ width: 90, minHeight: 32, padding: '0.25rem 0.5rem' }} aria-label={t('questions.points')} />
                </label>
              )}
            />
          )}
          {foreign.length > 0 && (
            <div className="small muted" style={{ marginTop: '0.5rem' }}>
              {t('sections.fromOtherBank', { n: foreign.length })}:{' '}
              {foreign.map((p) => (
                <span key={p.question_id} className="badge badge--neutral" style={{ marginRight: 4 }}>
                  {p.text.slice(0, 40)}
                  <button type="button" className="icon-btn" aria-label={t('common:common.delete')} onClick={() => toggle(p.question_id, false)} style={{ marginLeft: 4 }}>
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
        <ErrorAlert error={error} onClose={() => setError(null)} />
      </div>
    </Modal>
  );
}
