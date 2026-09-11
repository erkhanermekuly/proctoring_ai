/** Банки вопросов: двухпанельный вид — слева банки и список вопросов с фильтрами, справа редактор (ТЗ §8, §11). */
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { teacherApi, QUESTION_TYPES, downloadResult, type Bank, type BankInput, type Question, type QuestionStats, type QuestionType } from '../api';
import { Checkbox, ConfirmDialog, ErrorAlert, lines, useHas } from '../common';
import { useUrlFilters } from '../hooks';
import { Chip, SearchField } from '../ui';
import { QuestionEditor } from './QuestionEditor';
import { useApi } from '@/shared/hooks/useApi';
import { Card, PageHeader, EmptyState, Stat } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Modal } from '@/shared/ui/Modal';
import { Field } from '@/shared/ui/Field';
import { Skeleton } from '@/shared/ui/Skeleton';
import { SplitLayout } from '@/shared/ui/SplitLayout';
import { Spinner } from '@/shared/ui/Spinner';
import { useToast } from '@/shared/ui/Toast';
import { pct } from '@/shared/utils/format';

const DIFFICULTIES = [1, 2, 3, 4, 5];

export function QuestionBanksPage() {
  const { t } = useTranslation(['teacher', 'common']);
  const has = useHas();
  const toast = useToast();
  const canWrite = has('questions:write');
  const canIO = has('questions:import_export');
  const { data: banks, loading: banksLoading, error: banksError, reload: reloadBanks } = useApi(() => teacherApi.banks({ include_archived: true }), []);
  const { data: courses } = useApi(() => teacherApi.courses({ include_archived: true }), []);
  const [filters, setFilters] = useUrlFilters({ bank: '', type: '', cat: '', diff: '', q: '', inactive: '' });
  const [search, setSearch] = useState(filters.q);
  const bank = banks?.find((b) => b.id === filters.bank) ?? banks?.[0] ?? null;
  const [bankDialog, setBankDialog] = useState<Bank | 'new' | null>(null);
  const includeInactive = filters.inactive === '1';
  const { data: questions, loading, error, reload } = useApi(
    () =>
      bank
        ? teacherApi.questions(bank.id, {
            question_type: filters.type || undefined,
            category: filters.cat || undefined,
            difficulty: filters.diff || undefined,
            search: filters.q || undefined,
            include_inactive: includeInactive,
          })
        : Promise.resolve(null),
    [bank?.id, filters.type, filters.cat, filters.diff, filters.q, includeInactive],
  );
  const [editor, setEditor] = useState<Question | 'new' | null>(null);
  const [del, setDel] = useState<Question | null>(null);
  const [stats, setStats] = useState<{ q: Question; s: QuestionStats | null; error?: unknown } | null>(null);
  const [ioError, setIoError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const items = useMemo(() => questions?.items ?? [], [questions]);
  const filtersActive = !!(filters.type || filters.cat || filters.diff || filters.q || includeInactive);

  async function exportBank(format: 'json' | 'csv') {
    if (!bank) return;
    setBusy(format);
    setIoError(null);
    try {
      downloadResult(await teacherApi.exportBank(bank.id, format), `bank-${bank.id.slice(0, 8)}.${format}`);
      toast.success(t('questions.exported'), format.toUpperCase());
    } catch (e) {
      setIoError(e);
    } finally {
      setBusy(null);
    }
  }
  async function importFile(file: File) {
    if (!bank) return;
    setBusy('import');
    setIoError(null);
    try {
      const fmt = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json';
      const r = await teacherApi.importBank(bank.id, file, fmt);
      const text = t('questions.importResult', { created: r.created, skipped: r.skipped, errors: r.errors.length });
      if (r.errors.length) toast.warning(text);
      else toast.success(text);
      void reload();
      void reloadBanks();
    } catch (e) {
      setIoError(e);
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  }
  async function showStats(q: Question) {
    setStats({ q, s: null });
    try {
      setStats({ q, s: await teacherApi.questionStats(q.id) });
    } catch (e) {
      setStats({ q, s: null, error: e });
    }
  }

  return (
    <div className="page">
      <PageHeader
        title={t('questions.title')}
        actions={
          canWrite && (
            <Button variant="primary" icon="plus" onClick={() => setBankDialog('new')}>
              {t('questions.createBank')}
            </Button>
          )
        }
      />
      {banksLoading && !banks && <Skeleton variant="card" count={2} />}
      <ErrorAlert error={banksError} />
      {banks && banks.length === 0 && (
        <EmptyState
          title={t('questions.noBanks')}
          action={
            canWrite ? (
              <Button variant="primary" icon="plus" onClick={() => setBankDialog('new')}>
                {t('questions.createBank')}
              </Button>
            ) : undefined
          }
        >
          {t('questions.noBanksHint')}
        </EmptyState>
      )}
      {bank && (
        <SplitLayout
          sideFirst
          sideWidth={380}
          side={
            <div className="stack">
            <Card
              icon="course"
              title={t('questions.banksPanel')}
              actions={
                canWrite && (
                  <Button size="sm" icon="edit" onClick={() => setBankDialog(bank)}>
                    {t('questions.editBank')}
                  </Button>
                )
              }
            >
              <div className="stack">
                <Field label={t('questions.bank')} htmlFor="bank-select">
                  <select id="bank-select" value={bank.id} onChange={(e) => setFilters({ bank: e.target.value })}>
                    {banks?.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.title} ({b.question_count})
                        {b.is_archived ? ` — ${t('common:status.ARCHIVED')}` : ''}
                      </option>
                    ))}
                  </select>
                </Field>
                {bank.description && <p className="muted small">{bank.description}</p>}
                {canIO && (
                  <div className="row gap wrap">
                    <Button size="sm" icon="download" loading={busy === 'json'} onClick={() => exportBank('json')}>
                      {t('common:common.export')} JSON
                    </Button>
                    <Button size="sm" icon="download" loading={busy === 'csv'} onClick={() => exportBank('csv')}>
                      {t('common:common.export')} CSV
                    </Button>
                    <label className="btn btn--secondary btn--sm" style={{ cursor: 'pointer' }}>
                      {busy === 'import' ? t('common:common.loading') : t('questions.import')}
                      <input
                        ref={fileRef}
                        type="file"
                        accept=".json,.csv,application/json,text/csv"
                        className="sr-only"
                        onChange={(e) => e.target.files?.[0] && importFile(e.target.files[0])}
                        disabled={busy === 'import'}
                      />
                    </label>
                  </div>
                )}
                <ErrorAlert error={ioError} onClose={() => setIoError(null)} />
              </div>
            </Card>

            <Card
              icon="question"
              title={t('questions.listPanel')}
              actions={
                canWrite && !bank.is_archived ? (
                  <Button size="sm" variant="primary" icon="plus" onClick={() => setEditor('new')}>
                    {t('questions.create')}
                  </Button>
                ) : undefined
              }
            >
              <div className="stack">
                <form
                  className="row gap wrap"
                  onSubmit={(e) => {
                    e.preventDefault();
                    setFilters({ q: search.trim() });
                  }}
                >
                  <SearchField id="qf-search" label={t('common:common.search')} value={search} onChange={setSearch} placeholder={t('questions.searchPlaceholder')} width={220} />
                  <Button type="submit" size="sm" icon="search">
                    {t('common:common.search')}
                  </Button>
                </form>

                <div className="stack" style={{ gap: 'var(--s-2)' }}>
                  <div className="field__label">{t('questions.typeFilter')}</div>
                  <div className="row gap wrap" style={{ gap: 6 }}>
                    <Chip active={!filters.type} onClick={() => setFilters({ type: '' })}>
                      {t('questions.allTypes')}
                    </Chip>
                    {QUESTION_TYPES.map((qt: QuestionType) => (
                      <Chip key={qt} active={filters.type === qt} onClick={() => setFilters({ type: filters.type === qt ? '' : qt })}>
                        {t(`questionTypes.${qt}`)}
                      </Chip>
                    ))}
                  </div>
                  <div className="field__label">{t('questions.difficultyFilter')}</div>
                  <div className="row gap wrap" style={{ gap: 6 }}>
                    {DIFFICULTIES.map((d) => (
                      <Chip key={d} active={filters.diff === String(d)} onClick={() => setFilters({ diff: filters.diff === String(d) ? '' : String(d) })} title={t(`questions.difficultyLevels.${d}`)}>
                        {d}
                      </Chip>
                    ))}
                  </div>
                  <div className="field__label">{t('questions.categoryFilter')}</div>
                  {(bank.categories ?? []).length === 0 ? (
                    <p className="muted small">{t('questions.noCategories')}</p>
                  ) : (
                    <div className="row gap wrap" style={{ gap: 6 }}>
                      {(bank.categories ?? []).map((c) => (
                        <Chip key={c} active={filters.cat === c} onClick={() => setFilters({ cat: filters.cat === c ? '' : c })}>
                          {c}
                        </Chip>
                      ))}
                    </div>
                  )}
                  <Checkbox checked={includeInactive} onChange={(v) => setFilters({ inactive: v ? '1' : '' })} label={t('questions.includeInactive')} />
                  {filtersActive && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="close"
                      onClick={() => {
                        setSearch('');
                        setFilters({ type: '', cat: '', diff: '', q: '', inactive: '' });
                      }}
                    >
                      {t('questions.clearFilters')}
                    </Button>
                  )}
                </div>

                <ErrorAlert error={error} />
                {loading && !questions && <Skeleton variant="row" count={5} />}
                {questions && items.length === 0 && <p className="muted small">{t('questions.empty')}</p>}
                {items.length > 0 && (
                  <>
                    <p className="muted small">{t('questions.count', { n: questions?.total ?? items.length })}</p>
                    <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0, gap: 4, maxHeight: 520, overflowY: 'auto' }}>
                      {items.map((q) => {
                        const isActive = editor !== 'new' && editor?.id === q.id;
                        return (
                          <li key={q.id}>
                            <button
                              type="button"
                              className={`qbtn ${isActive ? 'qbtn--current' : ''}`}
                              style={{ width: '100%', height: 'auto', textAlign: 'left', padding: 'var(--s-2)', display: 'block' }}
                              aria-current={isActive ? 'true' : undefined}
                              onClick={() => setEditor(q)}
                            >
                              <span className={q.is_active ? '' : 'muted'}>{q.text.length > 90 ? `${q.text.slice(0, 90)}…` : q.text}</span>
                              <span className="row gap wrap small muted" style={{ marginTop: 4 }}>
                                <span>{t(`questionTypes.${q.question_type}`)}</span>
                                <span>
                                  {t('questions.difficultyShort')} {q.difficulty}
                                </span>
                                <span>
                                  {q.default_points} {t('questions.pointsShort')}
                                </span>
                                {q.category && <span>{q.category}</span>}
                                {!q.is_active && <span>{t('questions.inactive')}</span>}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
              </div>
            </Card>
            </div>
          }
        >
          <div className="stack">
            {editor ? (
              <QuestionEditor
                key={editor === 'new' ? 'new' : editor.id}
                bank={bank}
                question={editor === 'new' ? null : editor}
                onClose={() => setEditor(null)}
                headerActions={
                  editor !== 'new' ? (
                    <span className="row gap wrap">
                      <Button size="sm" icon="monitoring" onClick={() => showStats(editor)}>
                        {t('questions.stats')}
                      </Button>
                      {canWrite && (
                        <Button size="sm" variant="danger" icon="trash" onClick={() => setDel(editor)}>
                          {t('common:common.delete')}
                        </Button>
                      )}
                    </span>
                  ) : undefined
                }
                onSaved={(q) => {
                  setEditor(q);
                  void reload();
                  void reloadBanks();
                  toast.success(t('questions.saved'));
                }}
              />
            ) : (
              <Card icon="edit" title={t('questions.editorPanel')}>
                <EmptyState
                  title={t('questions.selectHint')}
                  action={
                    canWrite && !bank.is_archived ? (
                      <Button variant="primary" icon="plus" onClick={() => setEditor('new')}>
                        {t('questions.create')}
                      </Button>
                    ) : undefined
                  }
                />
              </Card>
            )}
          </div>
        </SplitLayout>
      )}

      <ConfirmDialog
        open={!!del}
        title={t('questions.deleteTitle')}
        text={del?.text}
        danger
        onClose={() => setDel(null)}
        onConfirm={async () => {
          if (del) await teacherApi.deleteQuestion(del.id);
          setEditor(null);
          void reload();
          void reloadBanks();
          toast.success(t('questions.deleted'));
        }}
      />

      {stats && (
        <Modal open title={t('questions.statsTitle')} onClose={() => setStats(null)}>
          <p className="small">{stats.q.text}</p>
          {!stats.s && !stats.error && <Spinner />}
          <ErrorAlert error={stats.error} />
          {stats.s && (
            <div className="grid grid--stats">
              <Stat label={t('stats.attempts')} value={stats.s.attempts} />
              <Stat label={t('questions.statsCorrect')} value={stats.s.correct} />
              <Stat label={t('stats.meanRatio')} value={pct(stats.s.mean_score_ratio)} />
              <Stat label={t('questions.pValue')} value={stats.s.p_value !== null ? stats.s.p_value.toFixed(2) : '—'} />
              <Stat label={t('questions.discrimination')} value={stats.s.discrimination !== null ? stats.s.discrimination.toFixed(2) : '—'} />
            </div>
          )}
          <p className="muted small">{t('questions.statsHint')}</p>
        </Modal>
      )}

      {bankDialog && (
        <BankDialog
          bank={bankDialog === 'new' ? null : bankDialog}
          courses={courses?.items.map((c) => ({ id: c.id, title: `${c.code} — ${c.title}` })) ?? []}
          onClose={() => setBankDialog(null)}
          onSaved={(b) => {
            setBankDialog(null);
            setFilters({ bank: b.id });
            void reloadBanks();
            toast.success(t('questions.bankSaved'), b.title);
          }}
        />
      )}
    </div>
  );
}

function BankDialog({ bank, courses, onClose, onSaved }: { bank: Bank | null; courses: { id: string; title: string }[]; onClose: () => void; onSaved: (b: Bank) => void }) {
  const { t } = useTranslation(['teacher', 'common']);
  const [title, setTitle] = useState(bank?.title ?? '');
  const [description, setDescription] = useState(bank?.description ?? '');
  const [courseId, setCourseId] = useState(bank?.course_id ?? '');
  const [categories, setCategories] = useState((bank?.categories ?? []).join('\n'));
  const [archived, setArchived] = useState(bank?.is_archived ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) {
      setError(new Error(t('common:common.required')));
      return;
    }
    setBusy(true);
    setError(null);
    const body: BankInput = { title: title.trim(), description: description.trim() || null, course_id: courseId || null, categories: lines(categories), ...(bank ? { is_archived: archived } : {}) };
    try {
      onSaved(bank ? await teacherApi.updateBank(bank.id, body) : await teacherApi.createBank(body));
    } catch (ex) {
      setError(ex);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open title={bank ? t('questions.editBank') : t('questions.createBank')} onClose={onClose}>
      <form onSubmit={save} className="stack">
        <Field label={t('common:common.name')} htmlFor="b-title" required>
          <input id="b-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={255} />
        </Field>
        <Field label={t('common:common.description')} htmlFor="b-desc">
          <textarea id="b-desc" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field label={t('exams.course')} htmlFor="b-course">
          <select id="b-course" value={courseId} onChange={(e) => setCourseId(e.target.value)}>
            <option value="">{t('examForm.noCourse')}</option>
            {courses.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('questions.categories')} htmlFor="b-cats" hint={t('examForm.linesHint')}>
          <textarea id="b-cats" rows={3} value={categories} onChange={(e) => setCategories(e.target.value)} />
        </Field>
        {bank && <Checkbox checked={archived} onChange={setArchived} label={t('questions.bankArchived')} />}
        <ErrorAlert error={error} onClose={() => setError(null)} />
        <div className="row gap">
          <Button type="submit" variant="primary" icon="check" loading={busy}>
            {t('common:common.save')}
          </Button>
          <Button type="button" onClick={onClose}>
            {t('common:common.cancel')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
