/**
 * Форма экзамена (ТЗ §8, §5, §14, §23): окно, длительность, попытки, рандомизация, режим прокторинга и набор детекторов,
 * разрешённые материалы/URL, видимость результатов, апелляции, offline-политика, требования к студенту.
 * Черновик автоматически сохраняется в браузере и восстанавливается при возврате к форме.
 */
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type AIProfile, type Course, type Exam, type ExamInput, type Policy, type ProctoringMode, DETECTORS } from '../api';
import { ErrorAlert, fromLocalInput, lines, numOrNull, toLocalInput } from '../common';
import { useDraft, useUnsavedWarning } from '../hooks';
import { DraftBanner, UnsavedHint } from '../ui';
import { Button } from '@/shared/ui/Button';
import { Card } from '@/shared/ui/Card';
import { BasicSection, MaterialsSection, OfflineSection, ProctoringAdvanced, ProctoringModeCards, RequirementsSection, ResultsSection, TimingSection, type SetField } from './examSections';

export interface ExamFormValues {
  title: string; description: string; instructions: string; rules_text: string; course_id: string; window_start: string; window_end: string; duration_minutes: string; max_attempts: string; pass_score_percent: string;
  shuffle_questions: boolean; shuffle_options: boolean; proctoring_mode: ProctoringMode; policy_id: string; ai_profile_id: string; overrideDetectors: boolean; detectors: Record<string, boolean>;
  allowed_materials: string; allowed_urls: string; results_visibility: string; appeals_enabled: boolean; appeal_window_hours: string; offline_policy: string; offline_grace_seconds: string;
  require_identity: boolean; require_screen_share: boolean; require_fullscreen: boolean; require_camera: boolean; require_mic: boolean; block_copy_paste: boolean; lockdown_level: string; external_id: string;
}

export function examToForm(e?: Exam | null): ExamFormValues {
  return {
    title: e?.title ?? '', description: e?.description ?? '', instructions: e?.instructions ?? '', rules_text: e?.rules_text ?? '', course_id: e?.course_id ?? '',
    window_start: toLocalInput(e?.window_start), window_end: toLocalInput(e?.window_end), duration_minutes: String(e?.duration_minutes ?? 60), max_attempts: String(e?.max_attempts ?? 1),
    pass_score_percent: e?.pass_score_percent !== null && e?.pass_score_percent !== undefined ? String(e.pass_score_percent) : '',
    shuffle_questions: e?.shuffle_questions ?? false, shuffle_options: e?.shuffle_options ?? false, proctoring_mode: e?.proctoring_mode ?? 'HYBRID', policy_id: e?.policy_id ?? '', ai_profile_id: e?.ai_profile_id ?? '',
    overrideDetectors: !!e?.detectors, detectors: { ...Object.fromEntries(DETECTORS.map((d) => [d, true])), ...(e?.detectors ?? {}) },
    allowed_materials: (e?.allowed_materials ?? []).join('\n'), allowed_urls: (e?.allowed_urls ?? []).join('\n'),
    results_visibility: e?.results_visibility ?? 'after_review', appeals_enabled: e?.appeals_enabled ?? true, appeal_window_hours: String(e?.appeal_window_hours ?? 72),
    offline_policy: e?.offline_policy ?? 'continue', offline_grace_seconds: String(e?.offline_grace_seconds ?? 300),
    require_identity: e?.require_identity ?? true, require_screen_share: e?.require_screen_share ?? true, require_fullscreen: e?.require_fullscreen ?? true, require_camera: e?.require_camera ?? true, require_mic: e?.require_mic ?? true,
    block_copy_paste: e?.block_copy_paste ?? true, lockdown_level: e?.lockdown_level ?? 'web', external_id: e?.external_id ?? '',
  };
}

export function formToPayload(v: ExamFormValues): ExamInput {
  return {
    title: v.title.trim(), description: v.description.trim() || null, instructions: v.instructions.trim() || null, rules_text: v.rules_text.trim() || null, course_id: v.course_id || null,
    window_start: fromLocalInput(v.window_start), window_end: fromLocalInput(v.window_end), duration_minutes: Number(v.duration_minutes) || 60, max_attempts: Number(v.max_attempts) || 1, pass_score_percent: numOrNull(v.pass_score_percent),
    shuffle_questions: v.shuffle_questions, shuffle_options: v.shuffle_options, proctoring_mode: v.proctoring_mode, policy_id: v.policy_id || null, ai_profile_id: v.ai_profile_id || null,
    detectors: v.overrideDetectors ? { ...v.detectors } : null, allowed_materials: lines(v.allowed_materials), allowed_urls: lines(v.allowed_urls),
    results_visibility: v.results_visibility, appeals_enabled: v.appeals_enabled, appeal_window_hours: Number(v.appeal_window_hours) || 0, offline_policy: v.offline_policy, offline_grace_seconds: Number(v.offline_grace_seconds) || 0,
    require_identity: v.require_identity, require_screen_share: v.require_screen_share, require_fullscreen: v.require_fullscreen, require_camera: v.require_camera, require_mic: v.require_mic, block_copy_paste: v.block_copy_paste,
    lockdown_level: v.lockdown_level, external_id: v.external_id.trim() || null,
  };
}

/** Минимальная валидация; ключи ошибок — teacher:examForm.errors.* */
export function validateExam(v: ExamFormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!v.title.trim()) errors.title = 'required';
  if (!(Number(v.duration_minutes) >= 1)) errors.duration_minutes = 'duration';
  if (!(Number(v.max_attempts) >= 1)) errors.max_attempts = 'attempts';
  if (v.window_start && v.window_end && new Date(v.window_end) <= new Date(v.window_start)) errors.window_end = 'window';
  return errors;
}

/**
 * Состояние формы экзамена: значения, ошибки, черновик в браузере и предупреждение о несохранённом.
 * Общий для мастера создания и вкладки «Настройки».
 */
export function useExamForm({ initial, draftKey, disabled }: { initial: ExamFormValues; draftKey: string; disabled?: boolean }) {
  const { t } = useTranslation(['teacher', 'common']);
  const [v, setV] = useState<ExamFormValues>(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const baseline = useRef(JSON.stringify(initial)).current;
  const dirty = useMemo(() => JSON.stringify(v) !== baseline, [v, baseline]);
  const draft = useDraft<ExamFormValues>(draftKey, v, dirty, !disabled);
  useUnsavedWarning(dirty && !disabled);
  const set: SetField = (k, val) => {
    setV((p) => ({ ...p, [k]: val }));
    // исправленное поле перестаёт подсвечиваться ошибкой сразу, не дожидаясь повторной проверки
    setErrors((e) => {
      if (!(k in e)) return e;
      const rest = { ...e };
      delete rest[k as string];
      return rest;
    });
  };
  const err = (k: string) => (errors[k] ? t(`examForm.errors.${errors[k]}`) : null);
  const showDraft = !disabled && draft.pending !== null && JSON.stringify(draft.pending.value) !== baseline;
  /** Проверить поля; `only` — проверить только часть (шаг мастера). */
  const validate = (only?: readonly string[]): boolean => {
    const all = validateExam(v);
    const errs = only ? Object.fromEntries(Object.entries(all).filter(([k]) => only.includes(k))) : all;
    setErrors(errs);
    return Object.keys(errs).length === 0;
  };
  const restoreDraft = () => {
    if (draft.pending) setV(draft.pending.value);
    draft.dismiss();
  };
  return { v, set, err, errors, dirty, draft, showDraft, validate, restoreDraft };
}

export function ExamForm({
  initial,
  courses,
  policies,
  profiles,
  onSubmit,
  submitLabel,
  onCancel,
  disabled,
  draftKey,
}: {
  initial: ExamFormValues;
  courses: Course[];
  policies: Policy[] | null;
  profiles: AIProfile[] | null;
  onSubmit: (payload: ExamInput) => Promise<void>;
  submitLabel: string;
  onCancel?: () => void;
  disabled?: boolean;
  /** Ключ черновика в localStorage: `exam-new` или `exam-<id>`. */
  draftKey: string;
}) {
  const { t } = useTranslation(['teacher', 'common']);
  const form = useExamForm({ initial, draftKey, disabled });
  const { v, set, err, dirty, draft } = form;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.validate()) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(formToPayload(v));
      draft.clear();
    } catch (ex) {
      setError(ex);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="stack" aria-label={t('examForm.aria')} noValidate>
      {form.showDraft && draft.pending && <DraftBanner savedAt={draft.pending.savedAt} onRestore={form.restoreDraft} onDiscard={draft.clear} />}
      <fieldset disabled={disabled || busy} style={{ border: 0, padding: 0, margin: 0 }} className="stack">
        <Card title={t('examForm.sections.basic')} icon="exam">
          <BasicSection v={v} set={set} err={err} courses={courses} />
        </Card>
        <Card title={t('examForm.sections.window')} icon="clock">
          <TimingSection v={v} set={set} err={err} />
        </Card>
        <Card title={t('examForm.sections.proctoring')} icon="proctor">
          <div className="stack">
            <ProctoringModeCards v={v} set={set} />
            <RequirementsSection v={v} set={set} />
            <ProctoringAdvanced v={v} set={set} policies={policies} profiles={profiles} />
          </div>
        </Card>
        <Card title={t('examForm.sections.results')} icon="results">
          <ResultsSection v={v} set={set} />
        </Card>
        <Card title={t('examForm.sections.offline')} icon="network">
          <OfflineSection v={v} set={set} />
        </Card>
        <Card title={t('examForm.sections.materials')} icon="policy">
          <MaterialsSection v={v} set={set} />
        </Card>
      </fieldset>
      <ErrorAlert error={error} onClose={() => setError(null)} />
      <div className="row gap wrap between form-actions">
        <span className="row gap wrap">
          <Button type="submit" variant="primary" icon="check" loading={busy} disabled={disabled}>
            {submitLabel}
          </Button>
          {onCancel && (
            <Button type="button" onClick={onCancel}>
              {t('common:common.cancel')}
            </Button>
          )}
          {!disabled && (dirty || draft.savedAt) && (
            <Button type="button" size="sm" variant="ghost" icon="trash" onClick={draft.clear}>
              {t('draft.discard')}
            </Button>
          )}
        </span>
        <UnsavedHint dirty={dirty && !disabled} savedAt={draft.savedAt} />
      </div>
    </form>
  );
}
