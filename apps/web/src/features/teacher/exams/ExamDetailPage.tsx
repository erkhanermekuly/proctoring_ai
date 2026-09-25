/** Карточка экзамена: настройки, вопросы, назначения, сессии, результаты, статистика; publish/unpublish/archive (ТЗ §8, §35). */
import { useState } from 'react';
import { useParams, useSearchParams, Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { teacherApi, duplicateExam, type Exam } from '../api';
import { ConfirmDialog, ErrorAlert, useHas } from '../common';
import { MetaItem } from '../ui';
import { ExamForm, examToForm } from './ExamForm';
import { SectionsTab } from './SectionsTab';
import { AssignmentsTab } from './AssignmentsTab';
import { SessionsTab } from './SessionsTab';
import { ResultsTab } from './ResultsTab';
import { StatsTab } from './StatsTab';
import { LaunchChecklist } from './LaunchChecklist';
import { useApi } from '@/shared/hooks/useApi';
import { PageHeader } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { Tabs } from '@/shared/ui/Tabs';
import { Spinner } from '@/shared/ui/Spinner';
import { Alert } from '@/shared/ui/Alert';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';

const TABS = ['settings', 'questions', 'assignments', 'sessions', 'results', 'stats'] as const;
type Action = 'publish' | 'unpublish' | 'archive' | 'delete';

export function ExamDetailPage() {
  const { t } = useTranslation(['teacher', 'common']);
  const { examId = '' } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const tab = (TABS as readonly string[]).includes(params.get('tab') ?? '') ? (params.get('tab') as string) : 'settings';
  const has = useHas();
  const { data: exam, loading, error, setData } = useApi(() => teacherApi.exam(examId), [examId]);
  const { data: courses } = useApi(() => teacherApi.courses({ include_archived: true }), []);
  const { data: policies } = useApi(() => teacherApi.policies(), []);
  const { data: profiles } = useApi(() => teacherApi.aiProfiles(), []);
  // перечитываем при смене вкладки: после назначения студентов чек-лист и счётчик должны обновиться
  const { data: assignmentCount } = useApi(() => (examId ? teacherApi.assignments(examId).then((r) => r.length).catch(() => null) : Promise.resolve(null)), [examId, tab]);
  const { data: sessionCount } = useApi(() => (examId ? teacherApi.examSessions(examId).then((r) => r.length).catch(() => null) : Promise.resolve(null)), [examId]);
  const [confirm, setConfirm] = useState<Action | null>(null);
  const [duplicate, setDuplicate] = useState(false);

  if (loading && !exam) return <Spinner />;
  if (error) return <div className="page"><ErrorAlert error={error} /></div>;
  if (!exam) return null;

  const archived = exam.status === 'ARCHIVED';
  const update = (e: Exam) => setData(e);
  async function doAction(kind: Action) {
    if (kind === 'delete') {
      try {
        await teacherApi.deleteExam(examId);
      } catch (e) {
        // сервер отказывает, если по экзамену есть сессии: показываем его объяснение целиком
        toast.error(t('examDetail.delete'), e instanceof Error ? e.message : String(e));
        return;
      }
      toast.success(t('examDetail.toast.deleted'));
      navigate('/teacher');
      return;
    }
    const fn = kind === 'publish' ? teacherApi.publish : kind === 'unpublish' ? teacherApi.unpublish : teacherApi.archive;
    update(await fn(examId));
    toast.success(t(`examDetail.toast.${kind === 'publish' ? 'published' : kind === 'unpublish' ? 'unpublished' : 'archived'}`));
  }
  const tabs = TABS.map((k) => ({
    key: k,
    label: t(`examTabs.${k}`),
    count: k === 'questions' ? exam.question_count : k === 'assignments' ? (assignmentCount ?? undefined) : k === 'sessions' ? (sessionCount ?? undefined) : undefined,
  }));

  return (
    <div className="page">
      <PageHeader
        breadcrumbs={
          <>
            <Link to="/teacher">{t('common:nav.exams')}</Link>
            <span className="breadcrumbs__sep" aria-hidden="true">
              /
            </span>
            <span>{exam.title}</span>
          </>
        }
        title={exam.title}
        subtitle={
          <span className="row gap wrap small">
            <Badge tone={statusTone(exam.status)}>{t(`common:status.${exam.status}`)}</Badge>
            <Badge tone="info">{t(`common:mode.${exam.proctoring_mode}`)}</Badge>
            <MetaItem icon="clock">
              {exam.window_start || exam.window_end ? `${fmtDateTime(exam.window_start)} — ${fmtDateTime(exam.window_end)}` : t('exams.noWindow')}
            </MetaItem>
            <MetaItem icon="monitoring">
              {exam.duration_minutes} {t('common:common.minutes')}
            </MetaItem>
            <MetaItem icon="refresh">{exam.max_attempts}</MetaItem>
            <MetaItem icon="audit">{t('examDetail.version', { v: exam.version })}</MetaItem>
          </span>
        }
        actions={
          <>
            {exam.status === 'DRAFT' && has('exams:publish') && (
              <Button variant="primary" icon="send" onClick={() => setConfirm('publish')} disabled={exam.question_count === 0}>
                {t('examDetail.publish')}
              </Button>
            )}
            {exam.status === 'PUBLISHED' && has('exams:publish') && (
              <Button icon="close" onClick={() => setConfirm('unpublish')}>
                {t('examDetail.unpublish')}
              </Button>
            )}
            {has('exams:write') && (
              <Button icon="refresh" onClick={() => setDuplicate(true)}>
                {t('examDetail.duplicate')}
              </Button>
            )}
            {!archived && has('exams:write') && (
              <Button icon="audit" onClick={() => setConfirm('archive')}>
                {t('examDetail.archive')}
              </Button>
            )}
            {/* удаление — только пока по экзамену никто не сдавал: иначе пропали бы результаты */}
            {has('exams:write') && (
              <Button variant="danger" icon="trash" onClick={() => setConfirm('delete')}>
                {t('examDetail.delete')}
              </Button>
            )}
          </>
        }
      />
      <LaunchChecklist
        exam={exam}
        assignmentCount={assignmentCount ?? null}
        canPublish={has('exams:publish')}
        canWatch={has('proctor:live')}
        // «Добавить вопросы» на пустом экзамене сразу открывает редактор вопроса
        onTab={(k) => setParams(k === 'questions' && exam.question_count === 0 ? { tab: k, add: '1' } : { tab: k })}
        onPublish={() => setConfirm('publish')}
      />
      {archived && <Alert kind="warning" title={t('examDetail.archivedHint')} />}
      <Tabs tabs={tabs} value={tab} onChange={(k) => setParams({ tab: k })} />
      {tab === 'settings' && (
        <ExamForm
          key={exam.updated_at}
          draftKey={`exam-${examId}`}
          initial={examToForm(exam)}
          courses={courses?.items ?? []}
          policies={policies ?? null}
          profiles={profiles ?? null}
          submitLabel={t('common:common.save')}
          disabled={archived || !has('exams:write')}
          onSubmit={async (payload) => {
            update(await teacherApi.updateExam(examId, payload));
            toast.success(t('examDetail.toast.saved'));
          }}
        />
      )}
      {tab === 'questions' && <SectionsTab exam={exam} onChange={update} />}
      {tab === 'assignments' && <AssignmentsTab exam={exam} />}
      {tab === 'sessions' && <SessionsTab exam={exam} />}
      {tab === 'results' && <ResultsTab exam={exam} />}
      {tab === 'stats' && <StatsTab exam={exam} />}
      <ConfirmDialog
        open={confirm !== null}
        title={confirm ? t(`examDetail.confirm.${confirm}.title`) : ''}
        text={confirm ? t(`examDetail.confirm.${confirm}.text`) : undefined}
        danger={confirm === 'archive' || confirm === 'delete'}
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          if (confirm) await doAction(confirm);
        }}
      />
      <ConfirmDialog
        open={duplicate}
        title={t('exams.duplicateTitle')}
        text={t('exams.duplicateText')}
        onClose={() => setDuplicate(false)}
        onConfirm={async () => {
          const copy = await duplicateExam(exam, t('exams.duplicateSuffix', { title: exam.title }));
          toast.success(t('exams.duplicated'), copy.title);
          navigate(`/teacher/exams/${copy.id}`);
        }}
      />
    </div>
  );
}
