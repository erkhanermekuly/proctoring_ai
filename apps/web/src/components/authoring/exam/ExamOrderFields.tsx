import { useId } from "react";
import { useTranslation } from "react-i18next";

import type { ExamFormState } from "../../../lib/exams/examForm";

interface ExamOrderFieldsProps {
  form: ExamFormState;
  onChange: (patch: Partial<ExamFormState>) => void;
}

/** Question order and random selection (step «Основное»). */
export function ExamOrderFields({ form, onChange }: ExamOrderFieldsProps) {
  const { t } = useTranslation();
  const ids = { perAttempt: useId(), perAttemptHint: useId(), shuffleQuestions: useId(), shuffleOptions: useId() };
  return (
    <fieldset className="ap-card ap-fieldset">
      <legend className="ap-card-title">{t("adminUi.exam.orderTitle")}</legend>
      <div className="ap-switch-row">
        <label htmlFor={ids.shuffleQuestions}>{t("authoring.exams.randomizeQuestions")}</label>
        <input
          id={ids.shuffleQuestions}
          type="checkbox"
          className="ap-switch"
          checked={form.randomizeQuestions}
          onChange={(event) => onChange({ randomizeQuestions: event.target.checked })}
        />
      </div>
      <div className="ap-switch-row">
        <label htmlFor={ids.shuffleOptions}>{t("authoring.exams.randomizeOptions")}</label>
        <input
          id={ids.shuffleOptions}
          type="checkbox"
          className="ap-switch"
          checked={form.randomizeOptions}
          onChange={(event) => onChange({ randomizeOptions: event.target.checked })}
        />
      </div>
      <div className="field">
        <label htmlFor={ids.perAttempt}>{t("authoring.exams.questionsPerAttempt")}</label>
        <input
          id={ids.perAttempt}
          type="number"
          min={1}
          max={1000}
          step={1}
          value={form.questionsPerAttempt}
          aria-describedby={ids.perAttemptHint}
          onChange={(event) => onChange({ questionsPerAttempt: event.target.value })}
        />
        <small id={ids.perAttemptHint}>
          {form.bankId ? t("authoring.subject.perAttemptHint") : t("authoring.exams.questionsPerAttemptHint", { count: form.questions.length })}
        </small>
      </div>
    </fieldset>
  );
}
