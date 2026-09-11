/**
 * Мастер создания экзамена (ТЗ §8): четыре коротких шага вместо длинной формы в окне.
 * Справа — живая сводка выбранного и что будет после создания: вопросы → студенты → публикация.
 * Черновик сохраняется в браузере и восстанавливается, если вкладку закрыли на полпути.
 */
import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { teacherApi } from '../api';
import { ErrorAlert, fromLocalInput } from '../common';
import { DraftBanner, UnsavedHint } from '../ui';
import { examToForm, formToPayload, useExamForm, validateExam, type ExamFormValues } from './ExamForm';
import { BasicSection, MaterialsSection, OfflineSection, ProctoringAdvanced, ProctoringModeCards, RequirementsSection, ResultsSection, TimingSection } from './examSections';
import { useApi } from '@/shared/hooks/useApi';
import { Card, PageHeader } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';

interface WizardStep {
  key: 'basic' | 'timing' | 'proctoring' | 'results';
  icon: IconName;
  /** Поля, которые проверяются перед переходом дальше. */
  fields: readonly (keyof ExamFormValues)[];
}

const STEPS: readonly WizardStep[] = [
  { key: 'basic', icon: 'exam', fields: ['title'] },
  { key: 'timing', icon: 'clock', fields: ['duration_minutes', 'max_attempts', 'window_end'] },
  { key: 'proctoring', icon: 'proctor', fields: [] },
  { key: 'results', icon: 'results', fields: [] },
];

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
  const [step, setStep] = useState(0);
  const [reached, setReached] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const top = useRef<HTMLDivElement>(null);
  const last = step === STEPS.length - 1;
  const current = STEPS[step]!;

  function go(to: number) {
    setStep(to);
    setReached((r) => Math.max(r, to));
    top.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }

  function next() {
    if (!form.validate(current.fields)) return;
    go(step + 1);
  }

  async function create() {
    // ошибки считаем сразу: состояние формы обновится только на следующем рендере
    const errs = Object.keys(validateExam(v));
    if (errs.length) {
      form.validate();
      const bad = STEPS.findIndex((s) => s.fields.some((f) => errs.includes(f)));
      if (bad >= 0) go(bad);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const exam = await teacherApi.createExam(formToPayload(v));
      draft.clear();
      toast.success(t('wizard.created'), exam.title);
      navigate(`/teacher/exams/${exam.id}?tab=questions`, { replace: true });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    // Enter в поле ведёт на следующий шаг, а не создаёт экзамен раньше времени
    if (last) void create();
    else next();
  }

  const courseName = courses?.items.find((c) => c.id === v.course_id)?.title;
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
        subtitle={t('wizard.subtitle', { n: step + 1, total: STEPS.length, step: t(`wizard.steps.${current.key}`) })}
      />

      <ol className="wizard-steps" aria-label={t('wizard.title')}>
        {STEPS.map((s, i) => {
          const state = i < step ? 'done' : i === step ? 'current' : 'todo';
          const canJump = i <= reached && i !== step;
          const body = (
            <>
              <span className="wizard-steps__mark">{state === 'done' ? <Icon name="check" size={15} /> : i + 1}</span>
              <span className="wizard-steps__text">
                <span className="wizard-steps__label">{t(`wizard.steps.${s.key}`)}</span>
                <span className="wizard-steps__hint">{t(`wizard.stepHints.${s.key}`)}</span>
              </span>
            </>
          );
          return (
            <li key={s.key} className={`wizard-steps__item wizard-steps__item--${state}`} aria-current={state === 'current' ? 'step' : undefined}>
              {canJump ? (
                <button type="button" className="wizard-steps__btn" onClick={() => go(i)}>
                  {body}
                </button>
              ) : (
                <span className="wizard-steps__btn">{body}</span>
              )}
            </li>
          );
        })}
      </ol>

      <div className="wizard">
        <form className="wizard__main stack" onSubmit={onSubmit} noValidate aria-label={t('examForm.aria')}>
          {form.showDraft && draft.pending && <DraftBanner savedAt={draft.pending.savedAt} onRestore={form.restoreDraft} onDiscard={draft.clear} />}
          <fieldset disabled={busy} className="wizard__fieldset">
            <Card title={t(`wizard.steps.${current.key}`)} icon={current.icon}>
              {current.key === 'basic' && <BasicSection v={v} set={set} err={err} courses={courses?.items.filter((c) => !c.is_archived) ?? []} />}
              {current.key === 'timing' && <TimingSection v={v} set={set} err={err} />}
              {current.key === 'proctoring' && (
                <div className="stack">
                  <ProctoringModeCards v={v} set={set} />
                  <RequirementsSection v={v} set={set} />
                  <ProctoringAdvanced v={v} set={set} policies={policies ?? null} profiles={profiles ?? null} />
                </div>
              )}
              {current.key === 'results' && (
                <div className="stack">
                  <ResultsSection v={v} set={set} />
                  <h3 className="wizard__subhead">{t('examForm.sections.offline')}</h3>
                  <OfflineSection v={v} set={set} />
                  <h3 className="wizard__subhead">{t('examForm.sections.materials')}</h3>
                  <MaterialsSection v={v} set={set} />
                </div>
              )}
            </Card>
          </fieldset>
          <ErrorAlert error={error} onClose={() => setError(null)} />
          <div className="wizard__nav">
            <span>
              {step > 0 ? (
                <Button type="button" icon="chevron-left" onClick={() => go(step - 1)} disabled={busy}>
                  {t('wizard.back')}
                </Button>
              ) : (
                <Button type="button" variant="ghost" onClick={() => navigate('/teacher')}>
                  {t('common:common.cancel')}
                </Button>
              )}
            </span>
            <UnsavedHint dirty={form.dirty} savedAt={draft.savedAt} />
            {last ? (
              <Button type="submit" variant="primary" icon="check" loading={busy}>
                {t('wizard.create')}
              </Button>
            ) : (
              <Button type="submit" variant="primary" iconRight="chevron-right">
                {t('wizard.next')}
              </Button>
            )}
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
