/** Статистика экзамена: распределение баллов, risk-распределение, инциденты по типам, качество вопросов (ТЗ §8). */
import { useTranslation } from 'react-i18next';
import { teacherApi, type Exam } from '../api';
import { ErrorAlert, eventLabel } from '../common';
import { useApi } from '@/shared/hooks/useApi';
import { Card, Stat } from '@/shared/ui/Card';
import { Table } from '@/shared/ui/Table';
import { Badge } from '@/shared/ui/Badge';
import { BarChart } from '@/shared/ui/BarChart';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { Alert } from '@/shared/ui/Alert';
import { pct } from '@/shared/utils/format';

const RISK_LEVELS = ['low', 'medium', 'high'] as const;
const RISK_COLORS: Record<string, string> = { low: 'var(--risk-low)', medium: 'var(--risk-medium)', high: 'var(--risk-high)' };

/** Распределение уровней риска цветными сегментами: доля сессий каждого уровня. */
function RiskBand({ counts }: { counts: Record<string, number> }) {
  const { t } = useTranslation(['teacher', 'common']);
  const total = RISK_LEVELS.reduce((acc, k) => acc + (counts[k] ?? 0), 0);
  if (total === 0) return <p className="muted small">{t('common:common.empty')}</p>;
  return (
    <div className="stack" style={{ gap: 'var(--s-2)' }}>
      <div className="row" style={{ height: 14, borderRadius: 'var(--r-pill)', overflow: 'hidden', border: '1px solid var(--border)' }} role="img" aria-label={t('stats.riskDistribution')}>
        {RISK_LEVELS.map((k) => {
          const n = counts[k] ?? 0;
          if (n === 0) return null;
          return <span key={k} style={{ width: `${(n / total) * 100}%`, background: RISK_COLORS[k], height: '100%' }} title={`${t(`common:risk.${k}`)}: ${n}`} />;
        })}
      </div>
      <ul className="row gap wrap small" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {RISK_LEVELS.map((k) => (
          <li key={k} className="row gap" style={{ gap: 6 }}>
            <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: 3, background: RISK_COLORS[k], display: 'inline-block' }} />
            <span>{t(`common:risk.${k}`)}</span>
            <span className="muted">{t('stats.riskShare', { n: counts[k] ?? 0, p: pct((counts[k] ?? 0) / total) })}</span>
          </li>
        ))}
      </ul>
      <p className="muted small">{t('stats.distributionHint')}</p>
    </div>
  );
}

export function StatsTab({ exam }: { exam: Exam }) {
  const { t } = useTranslation(['teacher', 'common']);
  const { data, loading, error } = useApi(() => teacherApi.examStats(exam.id), [exam.id]);
  if (loading && !data) return <CardsSkeleton count={4} />;
  if (error) return <ErrorAlert error={error} />;
  if (!data) return null;
  const incidents = Object.entries(data.incidents_by_type).sort((a, b) => b[1] - a[1]);
  return (
    <div className="stack">
      <Card title={t('stats.overview')} icon="dashboard">
        <div className="grid grid--stats">
          <Stat icon="users" label={t('stats.assigned')} value={data.assigned} />
          <Stat icon="monitoring" label={t('stats.sessions')} value={data.sessions_total} />
          <Stat icon="success" label={t('stats.completed')} value={data.completed} tone="success" />
          <Stat icon="clock" label={t('stats.inProgress')} value={data.in_progress} />
          <Stat icon="warning" label={t('stats.terminated')} value={data.terminated} tone={data.terminated > 0 ? 'warning' : 'default'} />
          <Stat icon="results" label={t('stats.mean')} value={data.mean_score ?? '—'} />
          <Stat icon="results" label={t('stats.median')} value={data.median_score ?? '—'} />
          <Stat icon="grading" label={t('stats.passRate')} value={pct(data.pass_rate)} />
        </div>
      </Card>
      <div className="grid grid--2">
        <Card title={t('stats.scoreDistribution')} icon="results">
          <BarChart ariaLabel={t('stats.scoreDistribution')} data={data.score_distribution.map((b) => ({ label: b.bucket, value: b.count, title: `${b.bucket}%: ${b.count}` }))} />
        </Card>
        <Card title={t('stats.riskDistribution')} icon="shield">
          <RiskBand counts={data.risk_distribution} />
          <Alert kind="info">{t('common:risk.disclaimer')}</Alert>
        </Card>
      </div>
      <Card title={t('stats.incidentsByType')} icon="incident">
        {incidents.length === 0 ? (
          <p className="muted small">{t('stats.noIncidents')}</p>
        ) : (
          <BarChart ariaLabel={t('stats.incidentsByType')} data={incidents.map(([k, v]) => ({ label: eventLabel(t, k), value: v, title: `${eventLabel(t, k)}: ${v}` }))} />
        )}
      </Card>
      <Card title={t('stats.questionQuality')} icon="question">
        <p className="muted small">{t('stats.questionQualityHint')}</p>
        <Table
          rows={data.questions}
          rowKey={(q) => q.question_id}
          caption={t('stats.questionQuality')}
          columns={[
            { key: 'text', title: t('questions.text'), render: (q) => q.text },
            { key: 'attempts', title: t('stats.attempts'), render: (q) => String(q.attempts), align: 'right' },
            { key: 'mean_ratio', title: t('stats.meanRatio'), render: (q) => pct(q.mean_ratio), align: 'right' },
            {
              key: 'flag',
              title: t('stats.flag'),
              render: (q) => (q.mean_ratio === null || q.attempts < 3 ? <span className="muted">{t('stats.fewData')}</span> : q.mean_ratio < 0.3 ? <Badge tone="warning">{t('stats.hard')}</Badge> : q.mean_ratio > 0.9 ? <Badge tone="info">{t('stats.easy')}</Badge> : <Badge tone="success">{t('stats.ok')}</Badge>),
            },
          ]}
        />
      </Card>
    </div>
  );
}
