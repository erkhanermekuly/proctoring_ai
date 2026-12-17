import { useId } from "react";
import { useTranslation } from "react-i18next";

import { localTimeZone } from "../../../lib/exams/datetime";
import type { ExamFormState } from "../../../lib/exams/examForm";

interface ExamScheduleFieldsProps {
  form: ExamFormState;
  onChange: (patch: Partial<ExamFormState>) => void;
}

/** Step «Основное»: title, description, window (local time → UTC), duration and attempts. */
export function ExamScheduleFields({ form, onChange }: ExamScheduleFieldsProps) {
  const { t } = useTranslation();
  const ids = {
    title: useId(),
    description: useId(),
    starts: useId(),
    ends: useId(),
    zone: useId(),
    duration: useId(),
    durationHint: useId(),
    attempts: useId(),
  };
  const zone = localTimeZone();
  return (
    <fieldset className="ap-card ap-fieldset">
      <legend className="ap-card-title">{t("adminUi.exam.basicsTitle")}</legend>
      <div className="field">
        <label htmlFor={ids.title}>{t("authoring.exams.titleField")}</label>
        <input id={ids.title} value={form.title} minLength={2} maxLength={255} required onChange={(event) => onChange({ title: event.target.value })} />
      </div>
      <div className="field">
        <label htmlFor={ids.description}>{t("authoring.exams.description")}</label>
        <textarea id={ids.description} value={form.description} rows={3} maxLength={10000} onChange={(event) => onChange({ description: event.target.value })} />
      </div>
      <div className="field-grid two">
        <div className="field">
          <label htmlFor={ids.starts}>{t("authoring.exams.startsAt")}</label>
          <input
            id={ids.starts}
            type="datetime-local"
            value={form.startsAt}
            required
            aria-describedby={ids.zone}
            onChange={(event) => onChange({ startsAt: event.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor={ids.ends}>{t("authoring.exams.endsAt")}</label>
          <input
            id={ids.ends}
            type="datetime-local"
            value={form.endsAt}
            required
            aria-describedby={ids.zone}
            onChange={(event) => onChange({ endsAt: event.target.value })}
          />
        </div>
      </div>
      <p className="ap-card-note" id={ids.zone}>
        {zone ? t("authoring.exams.timeZone", { zone }) : t("authoring.exams.timeZoneLocal")}
      </p>
      <div className="field-grid two">
        <div className="field">
          <label htmlFor={ids.duration}>{t("authoring.exams.duration")}</label>
          <input
            id={ids.duration}
            type="number"
            min={1}
            max={1440}
            step={1}
            value={form.duration}
            aria-describedby={ids.durationHint}
            onChange={(event) => onChange({ duration: event.target.value })}
          />
          <small id={ids.durationHint}>{t("authoring.exams.durationHint")}</small>
        </div>
        <div className="field">
          <label htmlFor={ids.attempts}>{t("authoring.exams.maxAttempts")}</label>
          <input
            id={ids.attempts}
            type="number"
            min={1}
            max={100}
            step={1}
            value={form.maxAttempts}
            onChange={(event) => onChange({ maxAttempts: event.target.value })}
          />
        </div>
      </div>
    </fieldset>
  );
}
