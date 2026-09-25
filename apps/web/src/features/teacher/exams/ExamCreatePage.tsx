/**
 * Создание экзамена (ТЗ §8): один экран — чтобы создать черновик, достаточно ввести название.
 * Остальные поля имеют рабочие значения по умолчанию и свёрнуты в «Настроить подробнее»;
 * изменить их можно и позже, на вкладке «Настройки» экзамена.
 * Черновик сохраняется в браузере и восстанавливается, если вкладку закрыли на полпути.
 */
import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { teacherApi, type Course } from '../api';
import { ErrorAlert, fromLocalInput } from '../common';
import { DraftBanner, UnsavedHint } from '../ui';
import { examToForm, formToPayload, useExamForm, validateExam } from './ExamForm';
import { BasicSection, MaterialsSection, OfflineSection, ProctoringAdvanced, ProctoringModeCards, RequirementsSection, ResultsSection, TimingSection } from './examSections';
import { useApi } from '@/shared/hooks/useApi';
import { Card, PageHeader } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Icon } from '@/shared/ui/Icon';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';

const REQ_KEYS = ['require_camera', 'require_mic', 'require_screen_share', 'require_fullscreen', 'require_identity', 'block_copy_paste'] as const;

export function ExamCreatePage() {
  const { t } = useTranslation(['teacher', 'common']);
  const navigate = useNavigate();
  const toast = useToast();
  const { data: courses } = useApi(() => teacherApi.courses({}), []);
  const { data: policies } = useApi(() => teacherApi.policies().catch(() => null), []);
  const { data: profiles } = useApi(() => teacherApi.aiProfiles().catch(() => null), []);
  const form = useExamForm({ initial: examToForm(null), draftKey: 'exam-new' });
  const { v, set, err, draft } = form;
  /** Курсы, созданные прямо здесь: список из useApi перезапрашивать ради этого не нужно. */
  const [added, setAdded] = useState<Course[]>([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const top = useRef<HTMLDivElement>(null);

  async function create() {
    // ошибки считаем сразу: состояние формы обновится только на следующем рендере
    const errs = Object.keys(validateExam(v));
    if (errs.length) {
      form.validate();
      // поле с ошибкой может быть в свёрнутом блоке — раскрываем, иначе ошибка не видна
      if (errs.some((k) => k !== 'title')) setMore(true);
      top.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const exam = await teacherApi.createExam(formToPayload(v));
      draft.clear();
      toast.success(t('wizard.created'), exam.title);
      // сразу открываем редактор первого вопроса — следующий обязательный шаг
      navigate(`/teacher/exams/${exam.id}?tab=questions&add=1`, { replace: true });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void create();
  }

  const courseList = [...(courses?.items.filter((c) => !c.is_archived) ?? []), ...added];
  const courseName = courseList.find((c) => c.id === v.course_id)?.title;
  const reqOn = REQ_KEYS.filter((k) => v[k]);
  const windowText = v.window_start || v.window_end
    ? `${v.window_start ? fmtDateTime(fromLocalInput(v.window_start)) : '…'} — ${v.window_end ? fmtDateTime(fromLocalInput(v.window_end)) : '…'}`
    : t('wizard.summary.anytime');

  return (
    <div className="page" ref={top}>
      <PageHeader
        breadcrumbs={
          <>
            <Link to="/teacher">{t('exams.title')}</Link>
            <span className="breadcrumbs__sep">/</span>
            <span>{t('wizard.title')}</span>
          </>
        }
        title={t('wizard.title')}
        subtitle={t('wizard.lead')}
      />

      <div className="wizard">
        <form className="wizard__main stack" onSubmit={onSubmit} noValidate aria-label={t('examForm.aria')}>
          {form.showDraft && draft.pending && <DraftBanner savedAt={draft.pending.savedAt} onRestore={form.restoreDraft} onDiscard={draft.clear} />}
          <fieldset disabled={busy} className="wizard__fieldset">
            <Card title={t('wizard.main')} icon="exam">
              <BasicSection v={v} set={set} err={err} courses={courseList} onCourseCreated={(c) => setAdded((p) => [...p, c])} />
            </Card>

            <details className="advanced" open={more} onToggle={(e) => setMore((e.target as HTMLDetailsElement).open)}>
              <summary>
                <Icon name="settings" size={15} /> {t('wizard.more')}
                <span className="xs muted">{t('wizard.moreHint')}</span>
              </summary>
              <div className="stack advanced__body">
                <Card title={t('examForm.sections.window')} icon="clock">
                  <TimingSection v={v} set={set} err={err} />
                </Card>
                <Card title={t('examForm.sections.proctoring')} icon="proctor">
                  <div className="stack">
                    <ProctoringModeCards v={v} set={set} />
                    <RequirementsSection v={v} set={set} />
                    <ProctoringAdvanced v={v} set={set} policies={policies ?? null} profiles={profiles ?? null} />
                  </div>
                </Card>
                <Card title={t('examForm.sections.results')} icon="results">
                  <div className="stack">
                    <ResultsSection v={v} set={set} />
                    <h3 className="wizard__subhead">{t('examForm.sections.offline')}</h3>
                    <OfflineSection v={v} set={set} />
                    <h3 className="wizard__subhead">{t('examForm.sections.materials')}</h3>
                    <MaterialsSection v={v} set={set} />
                  </div>
                </Card>
              </div>
            </details>
          </fieldset>
          <ErrorAlert error={error} onClose={() => setError(null)} />
          <div className="wizard__nav">
            <Button type="button" variant="ghost" onClick={() => navigate('/teacher')} disabled={busy}>
              {t('common:common.cancel')}
            </Button>
            <UnsavedHint dirty={form.dirty} savedAt={draft.savedAt} />
            <Button type="submit" variant="primary" icon="check" loading={busy}>
              {t('wizard.create')}
            </Button>
          </div>
        </form>

        <aside className="wizard__aside" aria-label={t('wizard.summary.title')}>
          <Card title={t('wizard.summary.title')} icon="list">
            <dl className="wizard-summary">
              <dt>{t('examForm.title')}</dt>
              <dd className={v.title.trim() ? '' : 'muted'}>{v.title.trim() || t('wizard.summary.untitled')}</dd>
              {courseName && (
                <>
                  <dt>{t('examForm.course')}</dt>
                  <dd>{courseName}</dd>
                </>
              )}
              <dt>{t('wizard.summary.timing')}</dt>
              <dd>
                {t('wizard.summary.duration', { m: v.duration_minutes || '—' })} · {t('wizard.summary.attempts', { count: Number(v.max_attempts) || 1 })}
                {v.pass_score_percent && ` · ${t('wizard.summary.pass', { p: v.pass_score_percent })}`}
              </dd>
              <dt>{t('wizard.summary.window')}</dt>
              <dd>{windowText}</dd>
              <dt>{t('examForm.mode')}</dt>
              <dd>{t(`common:mode.${v.proctoring_mode}`)}</dd>
              <dt>{t('examForm.sections.requirements')}</dt>
              <dd>
                {reqOn.length ? (
                  <span className="wizard-summary__chips">
                    {reqOn.map((k) => (
                      <span key={k} className="chip chip--sm">
                        {t(`examForm.reqShort.${k}`)}
                      </span>
                    ))}
                  </span>
                ) : (
                  <span className="muted">{t('wizard.summary.none')}</span>
                )}
              </dd>
              <dt>{t('examForm.resultsVisibility')}</dt>
              <dd>{t(`examForm.visibility.${v.results_visibility}`)}</dd>
            </dl>
          </Card>

          <Card title={t('wizard.next_steps.title')} icon="flag">
            <ol className="next-steps">
              <li className="next-steps__item next-steps__item--current">{t('wizard.next_steps.create')}</li>
              <li className="next-steps__item">{t('wizard.next_steps.questions')}</li>
              <li className="next-steps__item">{t('wizard.next_steps.assign')}</li>
              <li className="next-steps__item">{t('wizard.next_steps.publish')}</li>
            </ol>
          </Card>
        </aside>
      </div>
    </div>
  );
}
