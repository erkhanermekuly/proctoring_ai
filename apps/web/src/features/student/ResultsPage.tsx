import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { studentApi } from './api';
import { formatAnswer, formatCorrectAnswer } from './answerText';
import { useApi } from '@/shared/hooks/useApi';
import { Card, PageHeader, EmptyState, Stat, Hero } from '@/shared/ui/Card';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { Table } from '@/shared/ui/Table';
import { Spinner } from '@/shared/ui/Spinner';
import { TableSkeleton } from '@/shared/ui/Skeleton';
import { Alert } from '@/shared/ui/Alert';
import { Button } from '@/shared/ui/Button';
import { Icon } from '@/shared/ui/Icon';
import { ProgressRing } from '@/shared/ui/ProgressRing';
import { fmtDateTime } from '@/shared/utils/format';

export function ResultsListPage() {
  const { t } = useTranslation(['student', 'common']);
  const { data, loading } = useApi(() => studentApi.mine(), []);
  const completed = (data ?? []).filter((s) => s.status === 'COMPLETED');
  const avg = completed.length
    ? completed.reduce((acc, s) => acc + (s.score !== null && s.max_score ? s.score / s.max_score : 0), 0) / completed.length
    : null;

  return (
    <div className="page">
      <Hero title={t('results.title')} lead={t('results.lead')}>
        <div className="grid grid--stats" style={{ marginTop: 'var(--s-5)' }}>
          <Stat label={t('results.stats.attempts')} value={data?.length ?? 0} icon="exam" />
          <Stat label={t('results.stats.completed')} value={completed.length} icon="check" tone="success" />
          <Stat label={t('results.stats.average')} value={avg === null ? '—' : `${Math.round(avg * 100)}%`} icon="chart" />
        </div>
      </Hero>

      {loading && !data && <TableSkeleton rows={4} />}
      {data && data.length === 0 && <EmptyState title={t('common:common.empty')}>{t('results.emptyHint')}</EmptyState>}

      {data && data.length > 0 && (
        <Table
          rows={data}
          caption={t('results.title')}
          columns={[
            {
              key: 'exam',
              title: t('common:nav.exams'),
              render: (r) => (
                <Link to={`/student/results/${r.id}`}>
                  <strong>{t('results.attempt', { n: r.attempt_no })}</strong>
                  <br />
                  <span className="muted xs mono">{r.exam_id.slice(0, 8)}…</span>
                </Link>
              ),
            },
            { key: 'status', title: t('common:common.status'), render: (r) => <Badge tone={statusTone(r.status)} dot>{t(`common:status.${r.status}`)}</Badge> },
            { key: 'completed_at', title: t('common:common.date'), render: (r) => fmtDateTime(r.completed_at ?? r.started_at ?? r.created_at) },
            {
              key: 'score',
              title: t('results.score'),
              render: (r) =>
                r.score !== null && r.max_score ? (
                  <span className="row gap-sm">
                    <strong className="mono">
                      {r.score} / {r.max_score}
                    </strong>
                    <Badge tone={r.score / r.max_score >= 0.6 ? 'success' : 'warning'}>{Math.round((r.score / r.max_score) * 100)}%</Badge>
                  </span>
                ) : (
                  '—'
                ),
            },
            { key: 'grading', title: t('common:nav.grading'), render: (r) => <Badge tone={statusTone(r.grading_status)}>{t(`common:status.${r.grading_status}`)}</Badge> },
          ]}
        />
      )}
    </div>
  );
}

/**
 * Ответ выводится строками: одна позиция — одна строка. Одиночный ответ (текст эссе,
 * выбранный вариант) сохраняет переносы, перечисление показывается списком.
 */
function AnswerLines({ lines, empty }: { lines: string[]; empty?: string }) {
  if (lines.length === 0) return <p className="answer-text muted">{empty ?? '\u2014'}</p>;
  if (lines.length === 1) return <p className="answer-text">{lines[0]}</p>;
  return (
    <ul className="answer-list">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

export function ResultDetailPage() {
  const { t } = useTranslation(['student', 'common']);
  const { sessionId = '' } = useParams();
  const { data, loading, error } = useApi(() => studentApi.results(sessionId), [sessionId]);
  if (loading && !data) return <Spinner fullscreen />;
  if (error) return <Alert kind="error" title={error.message} />;
  if (!data) return null;

  const ratio = data.percent !== null ? data.percent / 100 : 0;
  const canAppeal = data.appeals_enabled && data.appeal_deadline && new Date(data.appeal_deadline) > new Date();

  return (
    <div className="page">
      <PageHeader
        title={data.exam_title}
        subtitle={`${t(`common:status.${data.status}`)} · ${fmtDateTime(data.completed_at)}`}
        breadcrumbs={
          <>
            <Link to="/student/results">{t('results.title')}</Link>
            <span className="breadcrumbs__sep">/</span>
            <span>{data.exam_title}</span>
          </>
        }
        actions={
          canAppeal && (
            <Link className="btn btn--secondary" to={`/student/appeals/new/${data.session_id}`}>
              <Icon name="appeal" size={17} className="btn__icon" />
              {t('results.appeal')}
            </Link>
          )
        }
      />

      {!data.visible && <Alert kind="info" title={t(`results.hidden.${data.visibility_reason ?? 'awaiting_review'}`)} />}

      {data.visible && (
        <Card className="result-summary">
          <div className="row gap wrap between">
            <div className="row gap">
              <ProgressRing
                value={ratio}
                size={92}
                stroke={8}
                tone={data.passed === false ? 'danger' : data.passed ? 'default' : 'warning'}
                ariaLabel={t('results.percent')}
                label={data.percent !== null ? `${data.percent}%` : '—'}
              />
              <div>
                <div className="stat__value mono">
                  {data.score ?? '—'} / {data.max_score ?? '—'}
                </div>
                <div className="stat__label">{t('results.score')}</div>
                {data.passed !== null && (
                  <Badge tone={data.passed ? 'success' : 'danger'} dot>
                    {data.passed ? t('results.passed') : t('results.notPassed')}
                  </Badge>
                )}
              </div>
            </div>
            <div className="grid grid--stats" style={{ flex: 1, minWidth: 260 }}>
              <Stat label={t('common:nav.grading')} value={t(`common:status.${data.grading_status}`)} icon="grading" />
              {data.pass_score_percent !== null && <Stat label={t('results.passScore')} value={`${data.pass_score_percent}%`} icon="flag" />}
              <Stat label={t('results.questions')} value={data.questions.length} icon="question" />
            </div>
          </div>
          {data.appeal_deadline && <p className="muted small" style={{ marginTop: 'var(--s-3)' }}>{t('results.appealUntil', { date: fmtDateTime(data.appeal_deadline) })}</p>}
        </Card>
      )}

      {data.visible &&
        data.questions.map((q) => {
          const score = q.score ?? 0;
          const full = score >= q.max_points;
          const partial = score > 0 && !full;
          const correctLines = q.correct_answer ? formatCorrectAnswer(q) : [];
          return (
            <Card
              key={q.question_id}
              tone={full ? 'success' : partial ? 'warning' : q.grading_status === 'PENDING_MANUAL' ? undefined : 'danger'}
              title={`${q.position}. ${q.text}`}
              actions={
                <Badge tone={full ? 'success' : partial ? 'warning' : q.grading_status === 'PENDING_MANUAL' ? 'neutral' : 'danger'}>
                  {q.grading_status === 'PENDING_MANUAL' ? t('common:status.PENDING_MANUAL') : `${score} / ${q.max_points}`}
                </Badge>
              }
            >
              <dl className="answer-review">
                <dt>{t('results.yourAnswer')}</dt>
                <dd>
                  <AnswerLines lines={formatAnswer(q)} empty={t('results.noAnswer')} />
                </dd>
                {correctLines.length > 0 && (
                  <>
                    <dt>{t('results.correctAnswer')}</dt>
                    <dd>
                      <AnswerLines lines={correctLines} />
                    </dd>
                  </>
                )}
                {q.explanation && (
                  <>
                    <dt>{t('results.explanation')}</dt>
                    <dd className="small muted">{q.explanation}</dd>
                  </>
                )}
                {q.grader_comment && (
                  <>
                    <dt>{t('results.comment')}</dt>
                    <dd className="small">{q.grader_comment}</dd>
                  </>
                )}
              </dl>
            </Card>
          );
        })}

      {data.visible && (
        <div className="row center" style={{ justifyContent: 'center', marginTop: 'var(--s-5)' }}>
          <Button icon="chevron-left" onClick={() => history.back()}>
            {t('common:common.back')}
          </Button>
        </div>
      )}
    </div>
  );
}
