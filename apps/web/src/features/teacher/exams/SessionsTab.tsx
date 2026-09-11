/** Сессии экзамена: студент, статус, risk score (объяснимый), баллы; переход к обзору сессии (ТЗ §8). */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { teacherApi, type Exam, type ResultRow, type SessionBrief } from '../api';
import { ErrorAlert, fmtScore, short } from '../common';
import { useUrlFilters } from '../hooks';
import { useApi } from '@/shared/hooks/useApi';
import { EmptyState } from '@/shared/ui/Card';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { Table } from '@/shared/ui/Table';
import { TableSkeleton } from '@/shared/ui/Skeleton';
import { Button, Segmented } from '@/shared/ui/Button';
import { RiskMeter } from '@/shared/ui/RiskMeter';
import { Alert } from '@/shared/ui/Alert';
import { fmtDateTime } from '@/shared/utils/format';

const STATUSES = ['CREATED', 'SYSTEM_CHECK', 'IDENTITY_CHECK', 'READY', 'IN_PROGRESS', 'TEMP_OFFLINE', 'SUBMITTING', 'COMPLETED', 'TERMINATED'];
const RISK_LEVELS = ['', 'low', 'medium', 'high'] as const;

export function SessionsTab({ exam }: { exam: Exam }) {
  const { t } = useTranslation(['teacher', 'common']);
  const [filters, setFilters] = useUrlFilters({ st: '', risk: '' });
  const { data, loading, error, reload } = useApi(() => teacherApi.examSessions(exam.id, filters.st || undefined), [exam.id, filters.st], { intervalMs: 30000 });
  const { data: results } = useApi(() => teacherApi.examResults(exam.id).catch(() => [] as ResultRow[]), [exam.id]);
  const byId = useMemo(() => new Map((results ?? []).map((r) => [r.session_id, r])), [results]);
  const name = (s: SessionBrief) => byId.get(s.id)?.full_name ?? short(s.user_id);
  const rows = (data ?? []).filter((s) => !filters.risk || s.risk_level === filters.risk);

  return (
    <div className="stack">
      <div className="row gap wrap between">
        <span className="row gap wrap">
          <label className="sr-only" htmlFor="ses-status">
            {t('common:common.status')}
          </label>
          <select id="ses-status" value={filters.st} onChange={(e) => setFilters({ st: e.target.value })} style={{ maxWidth: 240 }} aria-label={t('sessions.statusFilterAria')}>
            <option value="">{t('exams.allStatuses')}</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`common:status.${s}`)}
              </option>
            ))}
          </select>
          <Segmented
            ariaLabel={t('sessions.riskFilter')}
            value={filters.risk}
            onChange={(v) => setFilters({ risk: v })}
            options={RISK_LEVELS.map((k) => ({ value: k, label: k ? t(`common:risk.${k}`) : t('common:common.all') }))}
          />
        </span>
        <span className="row gap wrap">
          <span className="muted small">{t('sessions.count', { n: rows.length })}</span>
          <span className="muted small">{t('sessions.autoRefresh')}</span>
          <Button size="sm" icon="refresh" onClick={() => void reload()}>
            {t('sessions.refresh')}
          </Button>
        </span>
      </div>
      <Alert kind="info">{t('common:risk.disclaimer')}</Alert>
      {loading && !data && <TableSkeleton rows={6} />}
      <ErrorAlert error={error} />
      {data && rows.length === 0 && <EmptyState title={t('sessions.empty')} />}
      {rows.length > 0 && (
        <Table
          rows={rows}
          caption={t('examTabs.sessions')}
          columns={[
            { key: 'student', title: t('sessions.student'), render: (s) => <Link to={`/teacher/sessions/${s.id}`}>{name(s)}</Link> },
            { key: 'attempt', title: t('sessions.attempt'), render: (s) => String(s.attempt_no), align: 'center' },
            { key: 'status', title: t('common:common.status'), render: (s) => <Badge tone={statusTone(s.status)}>{t(`common:status.${s.status}`)}</Badge> },
            { key: 'identity', title: t('sessions.identity'), render: (s) => <Badge tone={statusTone(s.identity_status)}>{t(`common:status.${s.identity_status}`, { defaultValue: s.identity_status })}</Badge> },
            { key: 'risk', title: t('common:risk.score'), render: (s) => <RiskMeter score={s.risk_score} level={s.risk_level} compact /> },
            { key: 'score', title: t('sessions.score'), render: (s) => fmtScore(s.score, s.max_score), align: 'right' },
            { key: 'grading', title: t('common:nav.grading'), render: (s) => <Badge tone={statusTone(s.grading_status)}>{t(`common:status.${s.grading_status}`)}</Badge> },
            { key: 'started', title: t('sessions.started'), render: (s) => fmtDateTime(s.started_at) },
            { key: 'completed', title: t('sessions.completed'), render: (s) => fmtDateTime(s.completed_at) },
            { key: 'open', title: t('common:common.actions'), render: (s) => <Link className="btn btn--sm" to={`/teacher/sessions/${s.id}`}>{t('sessions.open')}</Link> },
          ]}
        />
      )}
    </div>
  );
}
