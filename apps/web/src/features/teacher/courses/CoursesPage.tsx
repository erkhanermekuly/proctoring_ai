/** Курсы преподавателя: карточки курсов и модальная форма (ТЗ §8). */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { teacherApi, type Course, type CourseInput } from '../api';
import { Checkbox, ConfirmDialog, ErrorAlert, useHas } from '../common';
import { useUrlFilters } from '../hooks';
import { SearchField } from '../ui';
import { useApi } from '@/shared/hooks/useApi';
import { Card, Hero, Stat, EmptyState } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Modal } from '@/shared/ui/Modal';
import { Field } from '@/shared/ui/Field';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';

export function CoursesPage() {
  const { t } = useTranslation(['teacher', 'common']);
  const has = useHas();
  const toast = useToast();
  const canWrite = has('courses:write');
  const [filters, setFilters] = useUrlFilters({ q: '', archived: '' });
  const [search, setSearch] = useState(filters.q);
  const showArchived = filters.archived === '1';
  const { data, loading, error, reload } = useApi(() => teacherApi.courses({ search: filters.q || undefined, include_archived: showArchived }), [filters.q, showArchived]);
  const [editing, setEditing] = useState<Course | 'new' | null>(null);
  const [del, setDel] = useState<Course | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const items = useMemo(() => data?.items ?? [], [data]);
  const totals = useMemo(
    () => ({ total: items.length, active: items.filter((c) => !c.is_archived).length, archived: items.filter((c) => c.is_archived).length }),
    [items],
  );

  async function toggleArchive(c: Course) {
    setBusy(c.id);
    try {
      await teacherApi.updateCourse(c.id, { is_archived: !c.is_archived });
      toast.success(c.is_archived ? t('courses.unarchived') : t('courses.archived'), c.title);
      void reload();
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="page">
      <Hero
        title={t('courses.title')}
        lead={t('courses.subtitle')}
        actions={
          canWrite && (
            <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
              {t('courses.create')}
            </Button>
          )
        }
      >
        <div className="grid grid--stats" style={{ marginTop: 'var(--s-4)' }}>
          <Stat icon="course" label={t('courses.stat.total')} value={totals.total} />
          <Stat icon="success" label={t('courses.stat.active')} value={totals.active} tone="success" />
          <Stat icon="audit" label={t('courses.stat.archived')} value={totals.archived} />
        </div>
      </Hero>

      <form
        className="row gap wrap"
        style={{ margin: 'var(--s-4) 0' }}
        onSubmit={(e) => {
          e.preventDefault();
          setFilters({ q: search.trim() });
        }}
      >
        <SearchField id="c-search" label={t('common:common.search')} value={search} onChange={setSearch} placeholder={t('courses.searchPlaceholder')} />
        <Button type="submit" icon="search">
          {t('common:common.search')}
        </Button>
        <Checkbox checked={showArchived} onChange={(v) => setFilters({ archived: v ? '1' : '' })} label={t('courses.showArchived')} />
      </form>

      {loading && !data && <CardsSkeleton count={6} />}
      <ErrorAlert error={error} />
      {data && items.length === 0 && (
        <EmptyState
          title={t('courses.empty')}
          action={
            canWrite ? (
              <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
                {t('courses.create')}
              </Button>
            ) : undefined
          }
        />
      )}
      {items.length > 0 && (
        <div className="grid grid--3">
          {items.map((c) => (
            <Card
              key={c.id}
              interactive
              icon="course"
              title={c.title}
              actions={c.is_archived ? <Badge tone="neutral">{t('common:status.ARCHIVED')}</Badge> : <Badge tone="success">{t('courses.active')}</Badge>}
              footer={
                <span className="row gap wrap between">
                  <span className="muted small">
                    {t('exams.updated')}: {fmtDateTime(c.updated_at)}
                  </span>
                  {canWrite && (
                    <span className="row gap wrap">
                      <Button size="sm" icon="edit" onClick={() => setEditing(c)}>
                        {t('common:common.edit')}
                      </Button>
                      <Button size="sm" icon="audit" loading={busy === c.id} onClick={() => void toggleArchive(c)}>
                        {c.is_archived ? t('courses.unarchive') : t('courses.archive')}
                      </Button>
                      <Button size="sm" variant="danger" icon="trash" onClick={() => setDel(c)}>
                        {t('common:common.delete')}
                      </Button>
                    </span>
                  )}
                </span>
              }
            >
              <p className="mono small" style={{ margin: 0 }}>
                {c.code}
              </p>
              <p className="small muted">{c.description ?? t('courses.noDescription')}</p>
              <Link className="btn btn--sm" to={`/teacher?q=${encodeURIComponent(c.title)}`}>
                {t('courses.open')}
              </Link>
            </Card>
          ))}
        </div>
      )}

      {editing && (
        <CourseDialog
          course={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(c) => {
            setEditing(null);
            void reload();
            toast.success(t('courses.saved'), c.title);
          }}
        />
      )}
      <ConfirmDialog
        open={!!del}
        title={t('courses.deleteTitle')}
        text={del ? `${del.code} — ${del.title}` : undefined}
        danger
        onClose={() => setDel(null)}
        onConfirm={async () => {
          if (del) await teacherApi.deleteCourse(del.id);
          void reload();
          toast.success(t('courses.deleted'));
        }}
      />
    </div>
  );
}

function CourseDialog({ course, onClose, onSaved }: { course: Course | null; onClose: () => void; onSaved: (c: Course) => void }) {
  const { t } = useTranslation(['teacher', 'common']);
  const [v, setV] = useState<CourseInput>({ code: course?.code ?? '', title: course?.title ?? '', description: course?.description ?? '', external_id: course?.external_id ?? '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  async function save(e: React.FormEvent) {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!v.title?.trim()) errs.title = t('common:common.required');
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    setError(null);
    // код не заполнен — сервер сгенерирует его из названия, поле в запрос не уходит
    const body: CourseInput = { code: v.code?.trim() || undefined, title: v.title?.trim(), description: v.description?.trim() || null, external_id: v.external_id?.trim() || null };
    try {
      onSaved(course ? await teacherApi.updateCourse(course.id, body) : await teacherApi.createCourse(body));
    } catch (ex) {
      setError(ex);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open title={course ? t('courses.edit') : t('courses.create')} onClose={onClose}>
      <form onSubmit={save} className="stack">
        <Field label={t('common:common.name')} htmlFor="c-title" required error={errors.title}>
          <input id="c-title" value={v.title ?? ''} onChange={(e) => setV({ ...v, title: e.target.value })} maxLength={255} />
        </Field>
        <Field label={t('courses.code')} htmlFor="c-code" hint={t('courses.codeHint')} error={errors.code}>
          <input id="c-code" value={v.code ?? ''} onChange={(e) => setV({ ...v, code: e.target.value })} maxLength={64} placeholder={t('courses.codeAuto')} />
        </Field>
        <Field label={t('common:common.description')} htmlFor="c-desc">
          <textarea id="c-desc" rows={3} value={v.description ?? ''} onChange={(e) => setV({ ...v, description: e.target.value })} />
        </Field>
        <Field label={t('courses.externalId')} htmlFor="c-ext" hint={t('courses.externalIdHint')}>
          <input id="c-ext" value={v.external_id ?? ''} onChange={(e) => setV({ ...v, external_id: e.target.value })} />
        </Field>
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
