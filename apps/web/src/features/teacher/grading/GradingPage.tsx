/** Очередь ручной проверки открытых вопросов (essay, file_upload) по экзаменам (ТЗ §8, §11). */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { teacherApi, type GradingItem } from '../api';
import { AnswerView } from '../AnswerView';
import { Checkbox, ErrorAlert } from '../common';
import { useUrlFilters } from '../hooks';
import { Kbd } from '../ui';
import { useApi } from '@/shared/hooks/useApi';
import { Card, Hero, Stat, EmptyState } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { Field } from '@/shared/ui/Field';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { ProgressBar } from '@/shared/ui/ProgressRing';
import { useToast } from '@/shared/ui/Toast';

interface Draft { score: string; comment: string }
const keyOf = (i: GradingItem) => `${i.session_id}-${i.question_id}`;
const isPending = (i: GradingItem) => i.grading_status === 'PENDING_MANUAL' || i.grading_status === 'NOT_GRADED';

export function GradingPage() {
  const { t } = useTranslation(['teacher', 'common']);
  const toast = useToast();
  const [filters, setFilters] = useUrlFilters({ exam: '', pending: '1' });
  const onlyPending = filters.pending !== '0';
  const { data: exams, loading: examsLoading, error: examsError } = useApi(() => teacherApi.exams(), []);
  const selected = filters.exam || exams?.items.find((e) => e.status !== 'DRAFT')?.id || exams?.items[0]?.id || '';
  const { data: items, loading, error, setData } = useApi(() => (selected ? teacherApi.gradingQueue(selected) : Promise.resolve(null)), [selected]);

  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [active, setActive] = useState<string | null>(null);

  const shown = useMemo(() => (items ?? []).filter((i) => !onlyPending || isPending(i)), [items, onlyPending]);
  const grouped = useMemo(() => {
    const map = new Map<string, GradingItem[]>();
    shown.forEach((i) => map.set(i.session_id, [...(map.get(i.session_id) ?? []), i]));
    return [...map.entries()];
  }, [shown]);
  const all = useMemo(() => items ?? [], [items]);
  const pending = all.filter(isPending).length;
  const graded = all.length - pending;
  const meanRatio = useMemo(() => {
    const done = all.filter((i) => i.manual_score !== null && i.max_points > 0);
    return done.length ? done.reduce((acc, i) => acc + (i.manual_score ?? 0) / i.max_points, 0) / done.length : null;
  }, [all]);

  const draftOf = useCallback(
    (item: GradingItem): Draft => drafts[keyOf(item)] ?? { score: item.manual_score !== null ? String(item.manual_score) : '', comment: item.grader_comment ?? '' },
    [drafts],
  );
  const patchDraft = useCallback(
    (item: GradingItem, patch: Partial<Draft>) => setDrafts((p) => ({ ...p, [keyOf(item)]: { ...(p[keyOf(item)] ?? { score: item.manual_score !== null ? String(item.manual_score) : '', comment: item.grader_comment ?? '' }), ...patch } })),
    [],
  );

  const submit = useCallback(
    async (item: GradingItem) => {
      const k = keyOf(item);
      const d = draftOf(item);
      const n = Number(d.score);
      if (d.score.trim() === '' || !Number.isFinite(n) || n < 0 || n > item.max_points) {
        setErrors((p) => ({ ...p, [k]: t('grading.errors.score', { max: item.max_points }) }));
        return;
      }
      setErrors((p) => ({ ...p, [k]: '' }));
      setBusy(k);
      setFailure(null);
      try {
        const comment = d.comment.trim() || null;
        await teacherApi.grade(item.session_id, item.question_id, { score: n, comment });
        setData((prev) => (prev ?? []).map((x) => (keyOf(x) === k ? { ...x, manual_score: n, grader_comment: comment, grading_status: 'GRADED' } : x)));
        toast.success(t('grading.saved'), item.full_name);
      } catch (e) {
        setFailure(e);
      } finally {
        setBusy(null);
      }
    },
    [draftOf, setData, t, toast],
  );

  // Горячие клавиши: цифры — балл активного ответа, Enter — отправить (подсказки показаны рядом).
  const itemsRef = useRef<GradingItem[]>([]);
  itemsRef.current = shown;
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return;
      if (!active) return;
      const item = itemsRef.current.find((i) => keyOf(i) === active);
      if (!item) return;
      if (/^[0-9]$/.test(e.key)) {
        const n = Number(e.key);
        if (n > item.max_points) return;
        e.preventDefault();
        patchDraft(item, { score: e.key });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        void submitRef.current(item);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [active, patchDraft]);

  return (
    <div className="page">
      <Hero title={t('grading.title')} lead={t('grading.subtitle')}>
        <div className="grid grid--stats" style={{ marginTop: 'var(--s-4)' }}>
          <Stat icon="clock" label={t('grading.stat.pending')} value={pending} tone={pending > 0 ? 'warning' : 'success'} />
          <Stat icon="check" label={t('grading.stat.graded')} value={graded} tone="success" />
          <Stat icon="results" label={t('grading.stat.mean')} value={meanRatio === null ? '—' : `${Math.round(meanRatio * 100)}%`} />
          <Stat
            icon="grading"
            label={t('grading.stat.progress')}
            value={all.length === 0 ? '—' : `${graded}/${all.length}`}
            hint={<ProgressBar value={all.length ? graded / all.length : 0} ariaLabel={t('grading.progressAria')} />}
          />
        </div>
      </Hero>

      <div className="row gap wrap between" style={{ margin: 'var(--s-4) 0' }}>
        <span className="row gap wrap">
          <label className="sr-only" htmlFor="gr-exam">
            {t('grading.exam')}
          </label>
          <select id="gr-exam" value={selected} onChange={(e) => setFilters({ exam: e.target.value })} style={{ maxWidth: 420 }} aria-label={t('grading.exam')}>
            {exams?.items.map((e) => (
              <option key={e.id} value={e.id}>
                {e.title} ({t(`common:status.${e.status}`)})
              </option>
            ))}
          </select>
          <Checkbox checked={onlyPending} onChange={(v) => setFilters({ pending: v ? '1' : '0' })} label={t('grading.onlyPending')} />
        </span>
        <span className="row gap wrap small muted">
          <span>{t('grading.hotkeys')}:</span>
          <Kbd>0</Kbd>
          <Kbd>1</Kbd>
          <Kbd>…</Kbd>
          <Kbd>9</Kbd>
          <Kbd>Enter</Kbd>
          <span>{t('grading.hotkeysHint')}</span>
        </span>
      </div>

      <ErrorAlert error={examsError ?? error} />
      <ErrorAlert error={failure} onClose={() => setFailure(null)} />
      {(examsLoading || loading) && !items && <CardsSkeleton count={3} />}
      {exams && exams.items.length === 0 && <EmptyState title={t('exams.empty')} />}
      {items && grouped.length === 0 && <EmptyState title={t('grading.empty')}>{t('grading.queueEmptyHint')}</EmptyState>}

      <div className="stack">
        {grouped.map(([sessionId, list]) => (
          <Card
            key={sessionId}
            icon="user"
            title={
              <Link to={`/teacher/sessions/${sessionId}`} className="link">
                {list[0]!.full_name}
              </Link>
            }
            actions={<Badge tone="neutral">{t('grading.count', { n: list.length })}</Badge>}
          >
            <div className="stack">
              {list.map((item) => {
                const k = keyOf(item);
                const d = draftOf(item);
                const half = Math.round((item.max_points / 2) * 100) / 100;
                return (
                  <section
                    key={k}
                    className={`card ${active === k ? 'card--success' : ''}`}
                    style={{ marginBottom: 0 }}
                    onFocusCapture={() => setActive(k)}
                    onMouseEnter={() => setActive(k)}
                    aria-label={item.question_text}
                  >
                    <div className="card__body stack">
                      <div className="row gap wrap between">
                        <strong>{item.question_text}</strong>
                        <span className="row gap wrap">
                          {active === k && <Badge tone="info">{t('grading.activeItem')}</Badge>}
                          <Badge tone="neutral">{t(`questionTypes.${item.question_type}`, { defaultValue: item.question_type })}</Badge>
                          <Badge tone={statusTone(item.grading_status)}>{t(`common:status.${item.grading_status}`, { defaultValue: item.grading_status })}</Badge>
                        </span>
                      </div>
                      <div className="field__label">{t('grading.answer')}</div>
                      <div className="code-block" style={{ fontFamily: 'inherit', wordBreak: 'break-word', fontSize: 'var(--fs-md)', lineHeight: 1.6 }}>
                        <AnswerView type={item.question_type} answer={item.answer} />
                      </div>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void submit(item);
                        }}
                        noValidate
                        className="row gap wrap"
                        style={{ alignItems: 'flex-end' }}
                        aria-label={t('grading.form')}
                      >
                        <span className="row gap wrap">
                          {[0, half, item.max_points].map((v, idx) => (
                            <Button
                              key={idx}
                              type="button"
                              size="sm"
                              onClick={() => patchDraft(item, { score: String(v) })}
                              aria-label={t('grading.quickAria', { score: v, max: item.max_points })}
                            >
                              {idx === 0 ? t('grading.quick.zero') : idx === 1 ? t('grading.quick.half') : t('grading.quick.max')}
                            </Button>
                          ))}
                        </span>
                        <Field label={t('grading.score', { max: item.max_points })} htmlFor={`score-${k}`} required error={errors[k] || null}>
                          <input id={`score-${k}`} type="number" min={0} max={item.max_points} step="0.5" value={d.score} onChange={(e) => patchDraft(item, { score: e.target.value })} style={{ width: 120 }} />
                        </Field>
                        <div style={{ flex: 1, minWidth: 240 }}>
                          <Field label={t('grading.comment')} htmlFor={`comment-${k}`}>
                            <input id={`comment-${k}`} value={d.comment} onChange={(e) => patchDraft(item, { comment: e.target.value })} maxLength={4000} />
                          </Field>
                        </div>
                        <Button type="submit" variant="primary" icon="check" loading={busy === k}>
                          {item.grading_status === 'GRADED' ? t('grading.regrade') : t('grading.save')}
                        </Button>
                      </form>
                    </div>
                  </section>
                );
              })}
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
