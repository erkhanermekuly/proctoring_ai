/** Секции экзамена: выбор вопросов из банков, random selection, баллы (ТЗ §8, §11). */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { teacherApi, type Bank, type Exam, type Section, type SectionInput } from '../api';
import { Checkbox, ConfirmDialog, ErrorAlert, numOrNull, PickList, useHas } from '../common';
import { useApi } from '@/shared/hooks/useApi';
import { Card, EmptyState } from '@/shared/ui/Card';
import { Icon } from '@/shared/ui/Icon';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Table } from '@/shared/ui/Table';
import { Modal } from '@/shared/ui/Modal';
import { Field } from '@/shared/ui/Field';
import { Spinner } from '@/shared/ui/Spinner';
import { useToast } from '@/shared/ui/Toast';

export function SectionsTab({ exam, onChange }: { exam: Exam; onChange: (e: Exam) => void }) {
  const { t } = useTranslation(['teacher', 'common']);
  const has = useHas();
  const toast = useToast();
  const canEdit = has('exams:write') && exam.status !== 'ARCHIVED';
  const { data: banks } = useApi(() => teacherApi.banks(), []);
  const [editing, setEditing] = useState<Section | 'new' | null>(null);
  const [del, setDel] = useState<Section | null>(null);
  const bankTitle = (id: string | null) => banks?.find((b) => b.id === id)?.title ?? '—';

  return (
    <div className="stack">
      <div className="row gap wrap between">
        <span className="muted small">{t('sections.summary', { n: exam.question_count, score: exam.max_score })}</span>
        {canEdit && (
          <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
            {t('sections.add')}
          </Button>
        )}
      </div>
      {exam.sections.length === 0 && (
        // Вопросы попадают в экзамен секциями из банка: без наполненного банка добавлять нечего —
        // говорим об этом прямо и ведём туда, где вопросы создаются
        <EmptyState title={t('sections.empty')}>
          <div className="stack stack--tight" style={{ alignItems: 'center' }}>
            <span>{t('sections.emptyHint')}</span>
            {banks && banks.every((b) => b.question_count === 0) ? (
              <>
                <span className="small muted">{t('sections.noBanks')}</span>
                <Link className="btn btn--primary" to="/teacher/questions">
                  <Icon name="question" size={16} className="btn__icon" />
                  {t('sections.toBanks')}
                </Link>
              </>
            ) : (
              canEdit && (
                <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
                  {t('sections.add')}
                </Button>
              )
            )}
          </div>
        </EmptyState>
      )}
      {exam.sections.map((s) => (
        <Card
          key={s.id}
          icon="question"
          title={
            <span className="row gap wrap">
              {s.order_index + 1}. {s.title}
              {s.random_count ? <Badge tone="info">{t('sections.random', { n: s.random_count })}</Badge> : null}
              {s.shuffle_questions ? <Badge tone="neutral">{t('sections.shuffle')}</Badge> : null}
              {s.points_override ? <Badge tone="neutral">{t('sections.pointsOverride', { p: s.points_override })}</Badge> : null}
            </span>
          }
          actions={
            canEdit && (
              <>
                <Button size="sm" icon="edit" onClick={() => setEditing(s)}>
                  {t('common:common.edit')}
                </Button>
                <Button size="sm" variant="danger" icon="trash" onClick={() => setDel(s)}>
                  {t('common:common.delete')}
                </Button>
              </>
            )
          }
        >
          <p className="muted small">
            {t('sections.bank')}: {bankTitle(s.bank_id)} · {t('sections.count', { n: s.questions.length })}
          </p>
          <Table
            rows={s.questions}
            caption={s.title}
            columns={[
              { key: 'n', title: '#', render: (q) => String(q.order_index + 1), width: '3rem' },
              { key: 'text', title: t('questions.text'), render: (q) => q.text },
              { key: 'type', title: t('questions.type'), render: (q) => t(`questionTypes.${q.question_type}`, { defaultValue: q.question_type }) },
              { key: 'difficulty', title: t('questions.difficulty'), render: (q) => String(q.difficulty), align: 'center' },
              { key: 'category', title: t('questions.category'), render: (q) => q.category ?? '—' },
              { key: 'points', title: t('questions.points'), render: (q) => (q.points ?? s.points_override ?? '—').toString(), align: 'right' },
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
