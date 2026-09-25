/** Список экзаменов преподавателя (ТЗ §8): сводка раздела, фильтры в URL, карточки экзаменов, дублирование. */
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { teacherApi, duplicateExam, type Exam } from '../api';
import { ConfirmDialog, ErrorAlert, useHas } from '../common';
import { useUrlFilters } from '../hooks';
import { MetaItem, SearchField } from '../ui';
import { useApi } from '@/shared/hooks/useApi';
import { Hero, Card, Stat, EmptyState } from '@/shared/ui/Card';
import { Button, Segmented } from '@/shared/ui/Button';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { Icon } from '@/shared/ui/Icon';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';

type StatusFilter = '' | 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
const FILTER_KEYS: Record<StatusFilter, string> = { '': 'all', DRAFT: 'draft', PUBLISHED: 'published', ARCHIVED: 'archived' };

export function ExamListPage() {
  const { t } = useTranslation(['teacher', 'common']);
  const navigate = useNavigate();
  const has = useHas();
  const toast = useToast();
  const [filters, setFilters] = useUrlFilters({ status: '', q: '' });
  const status = filters.status as StatusFilter;
  const [search, setSearch] = useState(filters.q);
  const [duplicating, setDuplicating] = useState<Exam | null>(null);
  const [deleting, setDeleting] = useState<Exam | null>(null);
  const { data, loading, error, reload } = useApi(() => teacherApi.exams({ status: status || undefined, search: filters.q || undefined }), [status, filters.q]);
  const { data: summary } = useApi(() => teacherApi.exams({}), []);
  const { data: courses } = useApi(() => teacherApi.courses({ include_archived: true }), []);
  const courseName = (id: string | null) => courses?.items.find((c) => c.id === id)?.title ?? null;

  const totals = useMemo(() => {
    const items = summary?.items ?? [];
    return {
      total: items.length,
      published: items.filter((e) => e.status === 'PUBLISHED').length,
      drafts: items.filter((e) => e.status === 'DRAFT').length,
      archived: items.filter((e) => e.status === 'ARCHIVED').length,
      questions: items.reduce((acc, e) => acc + e.question_count, 0),
    };
  }, [summary]);

  const filtered = data?.items ?? [];
  const canWrite = has('exams:write');

  return (
    <div className="page">
      <Hero
        title={t('exams.title')}
        lead={t('exams.subtitle')}
        actions={
          canWrite && (
            <Button variant="primary" icon="plus" onClick={() => navigate('/teacher/exams/new')}>
              {t('exams.create')}
            </Button>
          )
        }
      >
        <div className="grid grid--stats" style={{ marginTop: 'var(--s-4)' }}>
          <Stat icon="exam" label={t('exams.stat.total')} value={totals.total} />
          <Stat icon="success" label={t('exams.stat.published')} value={totals.published} tone="success" />
          <Stat icon="edit" label={t('exams.stat.drafts')} value={totals.drafts} />
          <Stat icon="audit" label={t('exams.stat.archived')} value={totals.archived} />
          <Stat icon="question" label={t('exams.stat.questions')} value={totals.questions} />
        </div>
      </Hero>

      <form
        className="row gap wrap between"
        style={{ margin: 'var(--s-4) 0' }}
        onSubmit={(e) => {
          e.preventDefault();
          setFilters({ q: search.trim() });
        }}
      >
        <Segmented
          ariaLabel={t('exams.filterAria')}
          value={status}
          onChange={(v) => setFilters({ status: v })}
          options={(Object.keys(FILTER_KEYS) as StatusFilter[]).map((k) => ({ value: k, label: t(`exams.filter.${FILTER_KEYS[k]}`) }))}
        />
        <span className="row gap wrap">
          <SearchField id="ex-search" label={t('common:common.search')} value={search} onChange={setSearch} placeholder={t('exams.searchPlaceholder')} />
          <Button type="submit" icon="search">
            {t('common:common.search')}
          </Button>
        </span>
      </form>

      <ErrorAlert error={error} />
      {loading && !data && <CardsSkeleton count={6} />}
      {data && filtered.length === 0 && (
        <EmptyState
          title={status || filters.q ? t('exams.emptyFiltered') : t('exams.empty')}
          action={
            canWrite && !status && !filters.q ? (
              <Button variant="primary" icon="plus" onClick={() => navigate('/teacher/exams/new')}>
                {t('exams.create')}
              </Button>
            ) : undefined
          }
        >
          {status || filters.q ? t('exams.emptyFilteredHint') : t('exams.emptyHint')}
        </EmptyState>
      )}
      {filtered.length > 0 && (
        <>
          <p className="muted small">{t('exams.found', { n: filtered.length })}</p>
          <div className="grid grid--2">
            {filtered.map((e) => (
              <Card
                key={e.id}
                interactive
                icon="exam"
                title={
                  <Link to={`/teacher/exams/${e.id}`} className="link">
                    {e.title}
                  </Link>
                }
                actions={
                  <span className="row gap wrap">
                    <Badge tone={statusTone(e.status)}>{t(`common:status.${e.status}`)}</Badge>
                    <Badge tone="info">{t(`common:mode.${e.proctoring_mode}`)}</Badge>
                  </span>
                }
                footer={
                  <span className="row gap wrap between">
                    <span className="muted small">{t('exams.updated')}: {fmtDateTime(e.updated_at)}</span>
                    <span className="row gap wrap">
                      {canWrite && (
                        <Button size="sm" icon="refresh" onClick={() => setDuplicating(e)}>
                          {t('exams.duplicate')}
                        </Button>
                      )}
                      {canWrite && (
                        <Button size="sm" variant="danger" icon="trash" onClick={() => setDeleting(e)}>
                          {t('exams.delete')}
                        </Button>
                      )}
                      <Link className="btn btn--primary btn--sm" to={`/teacher/exams/${e.id}`}>
                        {t('exams.open')}
                      </Link>
                    </span>
                  </span>
                }
              >
                {courseName(e.course_id) && (
                  <p className="small" style={{ margin: 0 }}>
                    <Icon name="course" size={14} /> {courseName(e.course_id)}
                  </p>
                )}
                <div className="row gap wrap small muted" style={{ marginTop: 'var(--s-2)' }}>
                  <MetaItem icon="clock" title={t('exams.window')}>
                    {e.window_start || e.window_end ? `${fmtDateTime(e.window_start)} — ${fmtDateTime(e.window_end)}` : t('exams.noWindow')}
                  </MetaItem>
                  <MetaItem icon="monitoring" title={t('exams.duration')}>
                    {e.duration_minutes} {t('common:common.minutes')}
                  </MetaItem>
                  <MetaItem icon="refresh" title={t('exams.attempts')}>
                    {e.max_attempts}
                  </MetaItem>
                  <MetaItem icon="question" title={t('exams.questions')}>
                    {e.question_count}
                  </MetaItem>
                </div>
              </Card>
            ))}
          </div>
        </>
      )}


      <ConfirmDialog
        open={!!deleting}
        title={t('exams.deleteTitle')}
        text={deleting ? `${deleting.title} — ${t('exams.deleteText')}` : undefined}
        danger
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await teacherApi.deleteExam(deleting.id);
          } catch (err) {
            // экзамен с сессиями удалить нельзя: показываем объяснение сервера, список не трогаем
            toast.error(t('exams.delete'), err instanceof Error ? err.message : String(err));
            return;
          }
          toast.success(t('exams.deleted'), deleting.title);
          void reload();
        }}
      />
      <ConfirmDialog
        open={!!duplicating}
        title={t('exams.duplicateTitle')}
        text={t('exams.duplicateText')}
        onClose={() => setDuplicating(null)}
        onConfirm={async () => {
          if (!duplicating) return;
          const copy = await duplicateExam(duplicating, t('exams.duplicateSuffix', { title: duplicating.title }));
          toast.success(t('exams.duplicated'), copy.title);
          navigate(`/teacher/exams/${copy.id}`);
        }}
      />
    </div>
  );
}
