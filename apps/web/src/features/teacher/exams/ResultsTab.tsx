/** Результаты экзамена: сводка, массовый выпуск результатов студентам, экспорт csv/xlsx/json (ТЗ §8). */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { teacherApi, downloadResult, isUnavailable, type Exam, type ResultRow } from '../api';
import { ConfirmDialog, ErrorAlert, fmtScore, useHas } from '../common';
import { useSelection } from '../hooks';
import { BulkBar, exportCsv } from '../ui';
import { VerdictBadge } from '../verdict';
import { useApi } from '@/shared/hooks/useApi';
import { Card, EmptyState, Stat } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { Table } from '@/shared/ui/Table';
import { TableSkeleton } from '@/shared/ui/Skeleton';
import { RiskMeter } from '@/shared/ui/RiskMeter';
import { Alert } from '@/shared/ui/Alert';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime, pct } from '@/shared/utils/format';

export function ResultsTab({ exam }: { exam: Exam }) {
  const { t } = useTranslation(['teacher', 'common']);
  const has = useHas();
  const toast = useToast();
  const { data, loading, error, reload } = useApi(() => teacherApi.examResults(exam.id), [exam.id]);
  const { selected, toggle, setAll, clear } = useSelection();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'selected' | 'all' | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const rows = useMemo(() => data ?? [], [data]);
  const stats = useMemo(() => {
    const graded = rows.filter((r) => r.grading_status === 'GRADED' || r.grading_status === 'AUTO_GRADED').length;
    const pending = rows.filter((r) => r.grading_status === 'PENDING_MANUAL' || r.grading_status === 'NOT_GRADED').length;
    const released = rows.filter((r) => r.results_released_at).length;
    const percents = rows.map((r) => r.percent).filter((p): p is number => p !== null);
    return { graded, pending, released, mean: percents.length ? percents.reduce((a, b) => a + b, 0) / percents.length : null };
  }, [rows]);

  async function release(ids?: string[]) {
    setBusy('release');
    setErr(null);
    try {
      const r = await teacherApi.releaseResults(exam.id, ids);
      toast.success(r.message ?? t('results.released'));
      clear();
      void reload();
    } catch (e) {
      setErr(e);
      throw e;
    } finally {
      setBusy(null);
    }
  }
  async function exportAs(format: 'csv' | 'xlsx' | 'json') {
    setBusy(format);
    setErr(null);
    try {
      downloadResult(await teacherApi.exportExamReport(exam.id, format), `exam-${exam.id.slice(0, 8)}-results.${format}`);
      toast.success(t('results.exported'), format.toUpperCase());
    } catch (e) {
      if (isUnavailable(e)) toast.info(t('results.exportUnavailable'));
      else {
        setErr(e);
        toast.error(t('results.exportFailed'));
      }
    } finally {
      setBusy(null);
    }
  }
  function exportSelected() {
    const chosen = rows.filter((r) => selected.has(r.session_id));
    exportCsv(
      chosen as unknown as Record<string, unknown>[],
      [
        { key: 'full_name', title: t('sessions.student') },
        { key: 'student_id', title: t('results.studentId') },
        { key: 'attempt_no', title: t('sessions.attempt') },
        { key: 'status', title: t('common:common.status') },
        { key: 'score', title: t('sessions.score') },
        { key: 'max_score', title: t('stats.mean') },
        { key: 'percent', title: t('results.percent') },
        { key: 'passed', title: t('results.passed') },
        { key: 'grading_status', title: t('common:nav.grading') },
        { key: 'risk_level', title: t('common:risk.level') },
        { key: 'verdict', title: t('verdict.title') },
        { key: 'verdict_override', title: t('verdict.override') },
        { key: 'confirmed_incidents', title: t('results.confirmedIncidents') },
        { key: 'results_released_at', title: t('results.releasedAt') },
      ],
      `exam-${exam.id.slice(0, 8)}-selected.csv`,
    );
    toast.success(t('results.exported'), t('bulk.selected', { n: chosen.length }));
  }

  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.session_id));

  return (
    <div className="stack">
      <Card title={t('examTabs.results')} icon="results">
        <div className="grid grid--stats">
          <Stat icon="users" label={t('results.stat.total')} value={rows.length} />
          <Stat icon="success" label={t('results.stat.graded')} value={stats.graded} tone="success" />
          <Stat icon="clock" label={t('results.stat.pending')} value={stats.pending} tone={stats.pending > 0 ? 'warning' : 'default'} />
          <Stat icon="send" label={t('results.stat.released')} value={stats.released} />
          <Stat icon="results" label={t('results.stat.meanPercent')} value={stats.mean === null ? '—' : `${stats.mean.toFixed(1)}%`} />
        </div>
        <div className="row gap wrap" style={{ marginTop: 'var(--s-3)' }}>
          {has('results:grade') && (
            <>
              <Button variant="primary" icon="send" loading={busy === 'release'} disabled={selected.size === 0} onClick={() => setConfirm('selected')}>
                {t('results.releaseSelected', { n: selected.size })}
              </Button>
              <Button icon="send" loading={busy === 'release'} disabled={rows.length === 0} onClick={() => setConfirm('all')}>
                {t('results.releaseAll')}
              </Button>
            </>
          )}
          {has('results:export') &&
            (['csv', 'xlsx', 'json'] as const).map((f) => (
              <Button key={f} icon="download" loading={busy === f} onClick={() => exportAs(f)}>
                {t('common:common.export')} {f.toUpperCase()}
              </Button>
            ))}
        </div>
        <p className="muted small" style={{ marginTop: 'var(--s-2)' }}>
          {t('results.releaseHint', { visibility: t(`examForm.visibility.${exam.results_visibility}`, { defaultValue: exam.results_visibility }) })}
        </p>
      </Card>

      <BulkBar count={selected.size} onClear={clear}>
        {has('results:grade') && (
          <Button size="sm" variant="primary" icon="send" onClick={() => setConfirm('selected')}>
            {t('results.releaseSelected', { n: selected.size })}
          </Button>
        )}
        <Button size="sm" icon="download" onClick={exportSelected}>
          {t('results.exportSelected')}
        </Button>
      </BulkBar>

      <ErrorAlert error={err} onClose={() => setErr(null)} />
      {loading && !data && <TableSkeleton rows={6} />}
      <ErrorAlert error={error} />
      {data && rows.length === 0 && <EmptyState title={t('results.empty')} />}
      {rows.length > 0 && (
        <>
          <Alert kind="info">{t('common:risk.disclaimer')}</Alert>
          <Table<ResultRow>
            rows={rows}
            rowKey={(r) => r.session_id}
            caption={t('examTabs.results')}
            columns={[
              {
                key: 'sel',
                title: (
                  <>
                    <label className="sr-only" htmlFor="res-all">
                      {t('bulk.selectAll')}
                    </label>
                    <input id="res-all" type="checkbox" checked={allSelected} onChange={(e) => setAll(rows.map((r) => r.session_id), e.target.checked)} />
                  </>
                ),
                width: '2.5rem',
                render: (r) => <input type="checkbox" aria-label={t('bulk.selectRow', { name: r.full_name })} checked={selected.has(r.session_id)} onChange={(e) => toggle(r.session_id, e.target.checked)} />,
              },
              { key: 'name', title: t('sessions.student'), render: (r) => <Link to={`/teacher/sessions/${r.session_id}`}>{r.full_name}</Link> },
              { key: 'student_id', title: t('results.studentId'), render: (r) => r.student_id ?? '—' },
              { key: 'attempt', title: t('sessions.attempt'), render: (r) => String(r.attempt_no), align: 'center' },
              { key: 'status', title: t('common:common.status'), render: (r) => <Badge tone={statusTone(r.status)}>{t(`common:status.${r.status}`)}</Badge> },
              { key: 'score', title: t('sessions.score'), render: (r) => fmtScore(r.score, r.max_score), align: 'right' },
              { key: 'percent', title: t('results.percent'), render: (r) => (r.percent !== null ? `${r.percent}%` : '—'), align: 'right' },
              { key: 'passed', title: t('results.passed'), render: (r) => (r.passed === null ? '—' : <Badge tone={r.passed ? 'success' : 'danger'}>{r.passed ? t('common:common.yes') : t('common:common.no')}</Badge>) },
              { key: 'grading', title: t('common:nav.grading'), render: (r) => <Badge tone={statusTone(r.grading_status)}>{t(`common:status.${r.grading_status}`)}</Badge> },
              { key: 'risk', title: t('common:risk.score'), render: (r) => <RiskMeter score={r.risk_score} level={r.risk_level} compact /> },
              { key: 'verdict', title: t('verdict.title'), render: (r) => <VerdictBadge data={{ verdict: r.verdict ?? null, verdict_override: r.verdict_override ?? null, ai_summary: r.ai_summary ?? null }} /> },
              { key: 'incidents', title: t('results.confirmedIncidents'), render: (r) => String(r.confirmed_incidents), align: 'center' },
              { key: 'released', title: t('results.releasedAt'), render: (r) => fmtDateTime(r.results_released_at) },
            ]}
          />
          <p className="muted small">{pct(rows.length ? stats.released / rows.length : 0)} · {t('results.stat.released')}</p>
        </>
      )}

      <ConfirmDialog
        open={confirm !== null}
        title={confirm === 'all' ? t('results.confirmReleaseAll.title') : t('results.confirmRelease.title')}
        text={confirm === 'all' ? t('results.confirmReleaseAll.text') : t('results.confirmRelease.text')}
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          await release(confirm === 'all' ? undefined : [...selected]);
        }}
      />
    </div>
  );
}
