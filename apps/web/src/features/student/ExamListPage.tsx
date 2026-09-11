import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { studentApi, type ExamStudentView } from './api';
import { useApi } from '@/shared/hooks/useApi';
import { Card, PageHeader, EmptyState, Stat, Hero } from '@/shared/ui/Card';
import { Button, Segmented } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { Alert } from '@/shared/ui/Alert';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';
import { ApiError, serverNow } from '@/shared/api/client';

const REQ: { key: string; icon: IconName }[] = [
  { key: 'require_identity', icon: 'user' },
  { key: 'require_camera', icon: 'camera' },
  { key: 'require_mic', icon: 'mic' },
  { key: 'require_screen_share', icon: 'screen' },
  { key: 'require_fullscreen', icon: 'monitor' },
  { key: 'block_copy_paste', icon: 'shield' },
];

type Filter = 'available' | 'upcoming' | 'all';

function windowState(e: ExamStudentView, now: Date): 'now' | 'soon' | 'closed' {
  if (e.window_start && new Date(e.window_start) > now) return 'soon';
  if (e.window_end && new Date(e.window_end) < now) return 'closed';
  return 'now';
}

export function ExamListPage() {
  const { t } = useTranslation(['student', 'common']);
  const navigate = useNavigate();
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>('all');
  const [starting, setStarting] = useState<string | null>(null);
  const { data, loading, error, reload } = useApi(() => studentApi.available(), [], { intervalMs: 60000 });
  const now = serverNow();

  const stats = useMemo(() => {
    const list = data ?? [];
    return {
      total: list.length,
      ready: list.filter((e) => e.can_start).length,
      soon: list.filter((e) => windowState(e, now) === 'soon').length,
      active: list.filter((e) => e.active_session_id).length,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const visible = (data ?? []).filter((e) => {
    if (filter === 'available') return e.can_start || e.active_session_id;
    if (filter === 'upcoming') return windowState(e, now) === 'soon';
    return true;
  });

  async function start(exam: ExamStudentView) {
    if (exam.active_session_id) {
      navigate(`/student/exam/${exam.active_session_id}`);
      return;
    }
    setStarting(exam.id);
    try {
      const s = await studentApi.createSession(exam.id, {
        user_agent: navigator.userAgent,
        platform: navigator.platform,
        screen: `${screen.width}x${screen.height}`,
        language: navigator.language,
      });
      navigate(`/student/exam/${s.id}`);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
      setStarting(null);
    }
  }

  return (
    <div className="page">
      <Hero
        title={t('list.title')}
        lead={t('common:app.tagline')}
        actions={
          <Button variant="ghost" icon="refresh" onClick={() => void reload()}>
            {t('common:common.refresh')}
          </Button>
        }
      >
        <div className="grid grid--stats" style={{ marginTop: 'var(--s-5)' }}>
          <Stat label={t('list.stats.total')} value={stats.total} icon="exam" />
          <Stat label={t('list.stats.ready')} value={stats.ready} icon="check" tone={stats.ready ? 'success' : 'default'} />
          <Stat label={t('list.stats.soon')} value={stats.soon} icon="clock" />
          <Stat label={t('list.stats.active')} value={stats.active} icon="play" tone={stats.active ? 'warning' : 'default'} />
        </div>
      </Hero>

      <PageHeader
        title={t('list.heading')}
        actions={
          <Segmented
            ariaLabel={t('list.filter')}
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: t('common:common.all') },
              { value: 'available', label: t('list.filters.available') },
              { value: 'upcoming', label: t('list.filters.upcoming') },
            ]}
          />
        }
      />

      {loading && !data && <CardsSkeleton count={3} />}
      {error && <Alert kind="error" title={error.message} />}
      {data && visible.length === 0 && <EmptyState title={t('list.empty')}>{t('list.emptyHint')}</EmptyState>}

      <div className="grid grid--2">
        {visible.map((exam) => {
          const state = windowState(exam, now);
          const active = Boolean(exam.active_session_id);
          return (
            <Card
              key={exam.id}
              ornament={active}
              tone={active ? 'warning' : undefined}
              icon="exam"
              title={exam.title}
              actions={
                <div className="row gap-sm wrap">
                  {active && <Badge tone="warning" dot pulse>{t('list.inProgress')}</Badge>}
                  <Badge tone="info" title={t(`common:mode.hint.${exam.proctoring_mode}`)}>
                    {t(`common:mode.${exam.proctoring_mode}`)}
                  </Badge>
                </div>
              }
            >
              {exam.description && <p className="muted small">{exam.description}</p>}

              <dl className="exam-meta">
                <div>
                  <dt>{t('list.window')}</dt>
                  <dd>
                    {fmtDateTime(exam.window_start)} — {fmtDateTime(exam.window_end)}
                    {state === 'soon' && <Badge tone="neutral">{t('list.notOpen')}</Badge>}
                  </dd>
                </div>
                <div>
                  <dt>{t('list.duration')}</dt>
                  <dd>
                    {exam.duration_minutes} {t('common:common.minutes')}
                  </dd>
                </div>
                <div>
                  <dt>{t('list.attempts')}</dt>
                  <dd>
                    {exam.attempts_used}/{exam.max_attempts} · {t('list.attemptsLeft', { n: exam.attempts_left })}
                  </dd>
                </div>
                <div>
                  <dt>{t('list.questions')}</dt>
                  <dd>{exam.question_count}</dd>
                </div>
              </dl>

              <div className="row gap-sm wrap" style={{ margin: 'var(--s-3) 0' }}>
                {REQ.filter((r) => exam.requirements[r.key]).map((r) => (
                  <span key={r.key} className="chip">
                    <Icon name={r.icon} size={13} />
                    {t(`list.req.${r.key}`)}
                  </span>
                ))}
              </div>

              {exam.allowed_materials && exam.allowed_materials.length > 0 && (
                <p className="small">
                  <strong>{t('list.materials')}:</strong> {exam.allowed_materials.join(', ')}
                </p>
              )}

              {exam.rules_text && (
                <details>
                  <summary className="small">{t('list.rules')}</summary>
                  <p className="small muted" style={{ whiteSpace: 'pre-line' }}>{exam.rules_text}</p>
                </details>
              )}

              {active ? (
                <Button variant="primary" icon="play" onClick={() => start(exam)}>
                  {t('list.continue')}
                </Button>
              ) : exam.can_start ? (
                <Button variant="primary" icon="play" loading={starting === exam.id} onClick={() => start(exam)}>
                  {t('list.start')}
                </Button>
              ) : (
                <Alert kind="info" title={t(`list.reason.${exam.reason ?? 'not_assigned'}`)} />
              )}
            </Card>
          );
        })}
      </div>
    </div>
  );
}
