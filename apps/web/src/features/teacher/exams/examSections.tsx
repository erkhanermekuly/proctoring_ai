/**
 * Разделы настроек экзамена (ТЗ §5, §8, §14, §23). Одни и те же блоки собирают и мастер создания
 * (по шагам), и вкладку «Настройки» уже созданного экзамена (целиком) — поля не расходятся.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { teacherApi, type AIProfile, type Course, type Policy, DETECTORS, OFFLINE_POLICIES, PROCTORING_MODES, RESULTS_VISIBILITY, type ProctoringMode } from '../api';
import { Checkbox, ErrorAlert } from '../common';
import type { ExamFormValues } from './ExamForm';
import { Button } from '@/shared/ui/Button';
import { Field } from '@/shared/ui/Field';
import { Icon, type IconName } from '@/shared/ui/Icon';

export type SetField = <K extends keyof ExamFormValues>(k: K, val: ExamFormValues[K]) => void;

/** Служебное значение в списке курсов: «создать новый прямо здесь». */
const NEW_COURSE = '__new__';

export interface SectionProps {
  v: ExamFormValues;
  set: SetField;
  err: (k: string) => string | null;
}

/**
 * Основное. Курс можно завести прямо здесь (`onCourseCreated`), не уходя на страницу курсов:
 * достаточно названия — код курса сервер генерирует сам (services/courses.py::code_from_title).
 */
export function BasicSection({ v, set, err, courses, onCourseCreated }: SectionProps & { courses: Course[]; onCourseCreated?: (c: Course) => void }) {
  const { t } = useTranslation(['teacher', 'common']);
  const [newCourse, setNewCourse] = useState<string | null>(null);
  const [courseBusy, setCourseBusy] = useState(false);
  const [courseError, setCourseError] = useState<unknown>(null);

  async function createCourse() {
    const title = (newCourse ?? '').trim();
    if (!title || !onCourseCreated) return;
    setCourseBusy(true);
    setCourseError(null);
    try {
      const course = await teacherApi.createCourse({ title });
      onCourseCreated(course);
      set('course_id', course.id);
      setNewCourse(null);
    } catch (e) {
      setCourseError(e);
    } finally {
      setCourseBusy(false);
    }
  }

  return (
    <div className="stack">
      <Field label={t('examForm.title')} htmlFor="ex-title" required error={err('title')}>
        <input id="ex-title" value={v.title} onChange={(e) => set('title', e.target.value)} maxLength={255} placeholder={t('examForm.titlePlaceholder')} />
      </Field>
      <div className="grid grid--2">
        {newCourse !== null ? (
          <Field label={t('examForm.newCourse')} htmlFor="ex-course-new" hint={t('examForm.newCourseHint')}>
            <span className="row gap">
              <input id="ex-course-new" value={newCourse} autoFocus onChange={(e) => setNewCourse(e.target.value)} maxLength={255} placeholder={t('examForm.newCoursePlaceholder')} />
              <Button type="button" size="sm" variant="primary" icon="check" loading={courseBusy} onClick={() => void createCourse()}>
                {t('common:common.add')}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setNewCourse(null)} disabled={courseBusy}>
                {t('common:common.cancel')}
              </Button>
            </span>
            <ErrorAlert error={courseError} onClose={() => setCourseError(null)} />
          </Field>
        ) : (
          <Field label={t('examForm.course')} htmlFor="ex-course">
            <select
              id="ex-course"
              value={v.course_id}
              onChange={(e) => {
                if (e.target.value === NEW_COURSE) setNewCourse('');
                else set('course_id', e.target.value);
              }}
            >
              <option value="">{t('examForm.noCourse')}</option>
              {courses.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.code} — {c.title}
                </option>
              ))}
              {onCourseCreated && <option value={NEW_COURSE}>{t('examForm.newCourse')}</option>}
            </select>
          </Field>
        )}
        <Field label={t('examForm.externalId')} htmlFor="ex-ext" hint={t('examForm.externalIdHint')}>
          <input id="ex-ext" value={v.external_id} onChange={(e) => set('external_id', e.target.value)} />
        </Field>
      </div>
      <Field label={t('examForm.description')} htmlFor="ex-desc">
        <textarea id="ex-desc" rows={2} value={v.description} onChange={(e) => set('description', e.target.value)} />
      </Field>
      <Field label={t('examForm.instructions')} htmlFor="ex-instr" hint={t('examForm.instructionsHint')}>
        <textarea id="ex-instr" rows={3} value={v.instructions} onChange={(e) => set('instructions', e.target.value)} />
      </Field>
      <Field label={t('examForm.rules')} htmlFor="ex-rules">
        <textarea id="ex-rules" rows={3} value={v.rules_text} onChange={(e) => set('rules_text', e.target.value)} />
      </Field>
    </div>
  );
}

export function TimingSection({ v, set, err }: SectionProps) {
  const { t } = useTranslation(['teacher', 'common']);
  return (
    <div className="stack">
      <div className="grid grid--3">
        <Field label={t('examForm.duration')} htmlFor="ex-dur" required error={err('duration_minutes')}>
          <input id="ex-dur" type="number" min={1} max={1440} value={v.duration_minutes} onChange={(e) => set('duration_minutes', e.target.value)} />
        </Field>
        <Field label={t('examForm.maxAttempts')} htmlFor="ex-att" required error={err('max_attempts')}>
          <input id="ex-att" type="number" min={1} max={20} value={v.max_attempts} onChange={(e) => set('max_attempts', e.target.value)} />
        </Field>
        <Field label={t('examForm.passScore')} htmlFor="ex-pass" hint={t('examForm.passScoreHint')}>
          <input id="ex-pass" type="number" min={0} max={100} step="0.5" value={v.pass_score_percent} onChange={(e) => set('pass_score_percent', e.target.value)} />
        </Field>
      </div>
      <div className="grid grid--2">
        <Field label={t('examForm.windowStart')} htmlFor="ex-ws" hint={t('examForm.windowHint')}>
          <input id="ex-ws" type="datetime-local" value={v.window_start} onChange={(e) => set('window_start', e.target.value)} />
        </Field>
        <Field label={t('examForm.windowEnd')} htmlFor="ex-we" error={err('window_end')}>
          <input id="ex-we" type="datetime-local" value={v.window_end} onChange={(e) => set('window_end', e.target.value)} />
        </Field>
      </div>
      <div className="grid grid--2">
        <Checkbox checked={v.shuffle_questions} onChange={(x) => set('shuffle_questions', x)} label={t('examForm.shuffleQuestions')} hint={t('examForm.shuffleQuestionsHint')} />
        <Checkbox checked={v.shuffle_options} onChange={(x) => set('shuffle_options', x)} label={t('examForm.shuffleOptions')} />
      </div>
    </div>
  );
}

const MODE_ICONS: Record<ProctoringMode, IconName> = { MANUAL: 'eye', HYBRID: 'sparkles', FULL_AI: 'ai', RECORDED_REVIEW: 'play' };

/** Режим — карточками: у каждого короткое пояснение, Hybrid помечен рекомендуемым (ТЗ §5). */
export function ProctoringModeCards({ v, set }: Pick<SectionProps, 'v' | 'set'>) {
  const { t } = useTranslation(['teacher', 'common']);
  return (
    <fieldset className="choice-grid" aria-describedby="ex-mode-hint">
      <legend className="field__label">{t('examForm.mode')}</legend>
      {PROCTORING_MODES.map((m) => (
        <label key={m} className={`choice-card ${v.proctoring_mode === m ? 'choice-card--on' : ''}`}>
          <input type="radio" name="proctoring_mode" value={m} checked={v.proctoring_mode === m} onChange={() => set('proctoring_mode', m)} className="sr-only" />
          <span className="choice-card__icon" aria-hidden="true">
            <Icon name={MODE_ICONS[m]} size={20} />
          </span>
          <span className="choice-card__text">
            <strong>
              {t(`common:mode.${m}`)}
              {m === 'HYBRID' && <span className="choice-card__badge">{t('examForm.recommended')}</span>}
            </strong>
            <span className="small muted">{t(`common:mode.hint.${m}`)}</span>
          </span>
        </label>
      ))}
      <p id="ex-mode-hint" className="xs muted choice-grid__note">{t('examForm.modeNote')}</p>
    </fieldset>
  );
}

const REQUIREMENTS: { key: 'require_camera' | 'require_mic' | 'require_screen_share' | 'require_fullscreen' | 'require_identity' | 'block_copy_paste'; icon: IconName }[] = [
  { key: 'require_camera', icon: 'camera' },
  { key: 'require_mic', icon: 'mic' },
  { key: 'require_screen_share', icon: 'screen' },
  { key: 'require_fullscreen', icon: 'monitor' },
  { key: 'require_identity', icon: 'user' },
  { key: 'block_copy_paste', icon: 'lock' },
];

/** Требования к студенту — плитками-переключателями: видно сразу, что включено. */
export function RequirementsSection({ v, set }: Pick<SectionProps, 'v' | 'set'>) {
  const { t } = useTranslation(['teacher', 'common']);
  return (
    <fieldset className="toggle-grid">
      <legend className="field__label">{t('examForm.sections.requirements')}</legend>
      {REQUIREMENTS.map(({ key, icon }) => (
        <label key={key} className={`toggle-tile ${v[key] ? 'toggle-tile--on' : ''}`}>
          <input type="checkbox" checked={v[key]} onChange={(e) => set(key, e.target.checked)} className="sr-only" />
          <Icon name={icon} size={18} />
          <span className="toggle-tile__label">{t(`examForm.req.${key}`)}</span>
          <span className="toggle-tile__switch" aria-hidden="true" />
        </label>
      ))}
    </fieldset>
  );
}

/** Политика, AI-профиль, lockdown и ручной набор детекторов — для тех, кому нужно тоньше. */
export function ProctoringAdvanced({ v, set, policies, profiles }: Pick<SectionProps, 'v' | 'set'> & { policies: Policy[] | null; profiles: AIProfile[] | null }) {
  const { t } = useTranslation(['teacher', 'common']);
  const [open, setOpen] = useState(Boolean(v.policy_id || v.ai_profile_id || v.overrideDetectors || v.lockdown_level !== 'web'));
  return (
    <details className="advanced" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>
        <Icon name="settings" size={15} /> {t('examForm.advanced')}
        <span className="xs muted">{t('examForm.advancedHint')}</span>
      </summary>
      <div className="stack advanced__body">
        <div className="grid grid--3">
          {policies && (
            <Field label={t('examForm.policy')} htmlFor="ex-policy" hint={t('examForm.policyHint')}>
              <select id="ex-policy" value={v.policy_id} onChange={(e) => set('policy_id', e.target.value)}>
                <option value="">{t('examForm.defaultForMode')}</option>
                {policies.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} (v{p.version}, {t(`common:mode.${p.mode}`, { defaultValue: p.mode })})
                  </option>
                ))}
              </select>
            </Field>
          )}
          {profiles && (
            <Field label={t('examForm.aiProfile')} htmlFor="ex-profile" hint={t('examForm.aiProfileHint')}>
              <select id="ex-profile" value={v.ai_profile_id} onChange={(e) => set('ai_profile_id', e.target.value)}>
                <option value="">{t('examForm.defaultForMode')}</option>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.kind}, v{p.version})
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label={t('examForm.lockdown')} htmlFor="ex-lock" hint={t('examForm.lockdownHint')}>
            <select id="ex-lock" value={v.lockdown_level} onChange={(e) => set('lockdown_level', e.target.value)}>
              <option value="web">{t('examForm.lockdownWeb')}</option>
              <option value="seb">{t('examForm.lockdownSeb')}</option>
            </select>
          </Field>
        </div>
        <Checkbox checked={v.overrideDetectors} onChange={(x) => set('overrideDetectors', x)} label={t('examForm.overrideDetectors')} hint={t('examForm.overrideDetectorsHint')} />
        {v.overrideDetectors && (
          <div className="grid grid--3">
            {DETECTORS.map((d) => (
              <Checkbox key={d} checked={v.detectors[d] ?? true} onChange={(x) => set('detectors', { ...v.detectors, [d]: x })} label={t(`detectors.${d}`)} />
            ))}
          </div>
        )}
      </div>
    </details>
  );
}

export function ResultsSection({ v, set }: Pick<SectionProps, 'v' | 'set'>) {
  const { t } = useTranslation(['teacher', 'common']);
  return (
    <div className="grid grid--3">
      <Field label={t('examForm.resultsVisibility')} htmlFor="ex-vis">
        <select id="ex-vis" value={v.results_visibility} onChange={(e) => set('results_visibility', e.target.value)}>
          {RESULTS_VISIBILITY.map((r) => (
            <option key={r} value={r}>
              {t(`examForm.visibility.${r}`)}
            </option>
          ))}
        </select>
      </Field>
      <Field label={t('examForm.appealWindow')} htmlFor="ex-appw">
        <input id="ex-appw" type="number" min={0} max={720} value={v.appeal_window_hours} onChange={(e) => set('appeal_window_hours', e.target.value)} disabled={!v.appeals_enabled} />
      </Field>
      <div style={{ alignSelf: 'end' }}>
        <Checkbox checked={v.appeals_enabled} onChange={(x) => set('appeals_enabled', x)} label={t('examForm.appealsEnabled')} />
      </div>
    </div>
  );
}

export function OfflineSection({ v, set }: Pick<SectionProps, 'v' | 'set'>) {
  const { t } = useTranslation(['teacher', 'common']);
  return (
    <div className="stack">
      <p className="muted small" style={{ margin: 0 }}>{t('examForm.offlineNote')}</p>
      <div className="grid grid--2">
        <Field label={t('examForm.offlinePolicy')} htmlFor="ex-off">
          <select id="ex-off" value={v.offline_policy} onChange={(e) => set('offline_policy', e.target.value)}>
            {OFFLINE_POLICIES.map((o) => (
              <option key={o} value={o}>
                {t(`examForm.offline.${o}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('examForm.offlineGrace')} htmlFor="ex-grace">
          <input id="ex-grace" type="number" min={0} max={3600} value={v.offline_grace_seconds} onChange={(e) => set('offline_grace_seconds', e.target.value)} />
        </Field>
      </div>
    </div>
  );
}

export function MaterialsSection({ v, set }: Pick<SectionProps, 'v' | 'set'>) {
  const { t } = useTranslation(['teacher', 'common']);
  return (
    <div className="grid grid--2">
      <Field label={t('examForm.materials')} htmlFor="ex-mat" hint={t('examForm.linesHint')}>
        <textarea id="ex-mat" rows={3} value={v.allowed_materials} onChange={(e) => set('allowed_materials', e.target.value)} />
      </Field>
      <Field label={t('examForm.urls')} htmlFor="ex-urls" hint={t('examForm.linesHint')}>
        <textarea id="ex-urls" rows={3} value={v.allowed_urls} onChange={(e) => set('allowed_urls', e.target.value)} />
      </Field>
    </div>
  );
}
