/** Отчёты: сводка по экзамену, исследовательские метрики (ТЗ §37), экспорт csv/xlsx/json (ТЗ §8, §17). */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { teacherApi, downloadResult, isUnavailable } from '../api';
import { ErrorAlert, useHas } from '../common';
import { useUrlFilters } from '../hooks';
import { GenericReport } from './Generic';
import { useApi } from '@/shared/hooks/useApi';
import { Card, PageHeader, EmptyState, Stat } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Field } from '@/shared/ui/Field';
import { Table } from '@/shared/ui/Table';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { Alert } from '@/shared/ui/Alert';
import { Tabs } from '@/shared/ui/Tabs';
import { BarChart } from '@/shared/ui/BarChart';
import { useToast } from '@/shared/ui/Toast';

const RISK_COLORS: Record<string, string> = { low: 'var(--risk-low)', medium: 'var(--risk-medium)', high: 'var(--risk-high)' };
/** Метрики §37, для которых есть пояснение (ключи ищутся на любом уровне отчёта). */
const METRIC_KEYS = ['precision', 'recall', 'f1', 'fpr', 'fnr', 'accuracy', 'support', 'agreement', 'inter_rater', 'latency_ms'] as const;
type MetricKey = (typeof METRIC_KEYS)[number];
interface MetricRow { id: string; path: string; key: MetricKey; value: number }

/** Собирает метрики качества AI из произвольной структуры отчёта. */
function collectMetrics(node: unknown, path: string[] = [], out: MetricRow[] = []): MetricRow[] {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return out;
  Object.entries(node as Record<string, unknown>).forEach(([k, v]) => {
    if (typeof v === 'number' && (METRIC_KEYS as readonly string[]).includes(k)) {
      out.push({ id: [...path, k].join('.'), path: path.join(' · '), key: k as MetricKey, value: v });
    } else if (v && typeof v === 'object') {
      collectMetrics(v, [...path, k], out);
    }
  });
  return out;
}

export function ReportsPage() {
  const { t } = useTranslation(['teacher', 'common']);
  const has = useHas();
  const toast = useToast();
  const [filters, setFilters] = useUrlFilters({ exam: '', tab: 'summary' });
  const tab = filters.tab === 'research' ? 'research' : 'summary';
  const { data: exams, loading: examsLoading, error: examsError } = useApi(() => teacherApi.exams(), []);
  const selected = filters.exam || exams?.items.find((e) => e.status !== 'DRAFT')?.id || exams?.items[0]?.id || '';
  const { data: report, loading, error } = useApi(() => (selected ? teacherApi.examReport(selected) : Promise.resolve(null)), [selected]);
  const { data: research, loading: rLoading, error: rError } = useApi(() => (selected && tab === 'research' ? teacherApi.researchReport(selected) : Promise.resolve(null)), [selected, tab]);
  const [busy, setBusy] = useState<string | null>(null);
  const [exportError, setExportError] = useState<unknown>(null);
  const labelFor = (k: string) => t(`reports.keys.${k}`, { defaultValue: k.replace(/_/g, ' ') });
  const metrics = useMemo(() => (research ? collectMetrics(research) : []), [research]);

  async function exportAs(format: 'csv' | 'xlsx' | 'json') {
    setBusy(format);
    setExportError(null);
    try {
      downloadResult(await teacherApi.exportExamReport(selected, format), `report-${selected.slice(0, 8)}.${format}`);
      toast.success(t('reports.exported'), format.toUpperCase());
    } catch (e) {
      if (isUnavailable(e)) toast.info(t('reports.unavailable'));
      else {
        setExportError(e);
        toast.error(t('results.exportFailed'));
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="page">
      <PageHeader title={t('reports.title')} subtitle={t('reports.subtitle')} />
      {examsLoading && !exams && <CardsSkeleton count={3} />}
      <ErrorAlert error={examsError} />
      {exams && exams.items.length === 0 && <EmptyState title={t('exams.empty')} />}
      {exams && exams.items.length > 0 && (
        <Card title={t('reports.exportTitle')} icon="download">
          <div className="row gap wrap between top">
            <Field label={t('reports.selectExam')} htmlFor="rep-exam" hint={t('reports.exportHint')}>
              <select id="rep-exam" value={selected} onChange={(e) => setFilters({ exam: e.target.value })} style={{ maxWidth: 420 }}>
                {exams.items.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.title} ({t(`common:status.${e.status}`)})
                  </option>
                ))}
              </select>
            </Field>
            {has('reports:export') && selected && (
              <span className="row gap wrap">
                {(['csv', 'xlsx', 'json'] as const).map((f) => (
                  <Button key={f} icon="download" loading={busy === f} onClick={() => exportAs(f)}>
                    {t('common:common.export')} {f.toUpperCase()}
                  </Button>
                ))}
              </span>
            )}
          </div>
          <ErrorAlert error={exportError} onClose={() => setExportError(null)} />
        </Card>
      )}
      {selected && (
        <>
          <Tabs
            tabs={[
              { key: 'summary', label: t('reports.summary') },
              { key: 'research', label: t('reports.research'), count: metrics.length || undefined },
            ]}
            value={tab}
            onChange={(k) => setFilters({ tab: k })}
          />
          {tab === 'summary' && (
            <>
              {loading && !report && <CardsSkeleton count={3} />}
              {error && (isUnavailable(error) ? <Alert kind="info" title={t('reports.unavailable')} /> : <ErrorAlert error={error} />)}
              {report && (
                <div className="stack">
                  <Alert kind="info">{t('common:risk.disclaimer')}</Alert>
                  {report.risk_distribution && Object.keys(report.risk_distribution).length > 0 && (
                    <Card title={t('reports.cards.risk')} icon="shield">
                      <div className="grid grid--stats">
                        {['low', 'medium', 'high'].map((k) => (
                          <Stat key={k} icon="shield" label={t(`common:risk.${k}`)} value={report.risk_distribution[k] ?? 0} tone={k === 'high' ? 'danger' : k === 'medium' ? 'warning' : 'default'} />
                        ))}
                      </div>
                      <BarChart
                        ariaLabel={t('stats.riskDistribution')}
                        data={['low', 'medium', 'high'].map((k) => ({ label: t(`common:risk.${k}`), value: report.risk_distribution[k] ?? 0, color: RISK_COLORS[k] }))}
                        maxBarWidth={48}
                      />
                    </Card>
                  )}
                  <Card title={t('reports.cards.summary')} icon="report">
                    <GenericReport
                      data={{ exam: report.exam, participants: report.participants, scores: report.scores, incidents: report.incidents, sessions: report.sessions, questions: report.questions, generated_at: report.generated_at }}
                      labelFor={labelFor}
                    />
                  </Card>
                </div>
              )}
            </>
          )}
          {tab === 'research' && (
            <div className="stack">
              <p className="muted small">{t('reports.researchHint')}</p>
              {rLoading && !research && <CardsSkeleton count={2} />}
              {rError && (isUnavailable(rError) ? <Alert kind="info" title={t('reports.unavailable')} /> : <ErrorAlert error={rError} />)}
              {research && metrics.length > 0 && (
                <Card title={t('reports.metricsTitle')} icon="ai">
                  <p className="muted small">{t('reports.metricsHint')}</p>
                  <Table<MetricRow>
                    rows={metrics}
                    rowKey={(r) => r.id}
                    caption={t('reports.metricsTitle')}
                    columns={[
                      { key: 'path', title: t('reports.keys.detector'), render: (r) => (r.path ? labelFor(r.path.split(' · ').pop() ?? r.path) : '—') },
                      { key: 'metric', title: t('reports.metric'), render: (r) => labelFor(r.key) },
                      { key: 'value', title: t('reports.value'), render: (r) => (Number.isInteger(r.value) ? String(r.value) : r.value.toFixed(3)), align: 'right' },
                      { key: 'meaning', title: t('reports.meaning'), render: (r) => t(`reports.metricDesc.${r.key}`) },
                    ]}
                  />
                </Card>
              )}
              {research && (
                <Card title={t('reports.cards.research')} icon="report">
                  <GenericReport data={research} labelFor={labelFor} />
                </Card>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
