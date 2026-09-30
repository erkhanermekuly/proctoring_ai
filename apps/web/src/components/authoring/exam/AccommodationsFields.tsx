import { useId } from "react";
import { useTranslation } from "react-i18next";

import { MAX_EXTRA_MINUTES, type AccommodationDraft } from "../../../lib/exams/accommodations";
import { DETECTOR_NAMES } from "../../../lib/types/exams";

interface AccommodationsFieldsProps {
  value: AccommodationDraft;
  onChange: (value: AccommodationDraft) => void;
  disabled?: boolean;
}

/** Extra time and AI detectors disabled for the student (ТЗ §27); browser events stay on. */
export function AccommodationsFields({ value, onChange, disabled }: AccommodationsFieldsProps) {
  const { t } = useTranslation();
  const ids = { extra: useId(), extraHint: useId(), note: useId(), noteHint: useId(), detectorsHint: useId() };
  return (
    <fieldset className="form-section accommodations" disabled={disabled}>
      <legend>{t("authoring.accommodations.title")}</legend>
      <div className="field">
        <label htmlFor={ids.extra}>{t("authoring.accommodations.extraTime")}</label>
        <input
          id={ids.extra}
          type="number"
          min={0}
          max={MAX_EXTRA_MINUTES}
          step={1}
          value={value.extraTime}
          aria-describedby={ids.extraHint}
          onChange={(event) => onChange({ ...value, extraTime: event.target.value })}
        />
        <small id={ids.extraHint}>{t("authoring.accommodations.extraTimeHint", { max: MAX_EXTRA_MINUTES })}</small>
      </div>
      <fieldset className="nested" aria-describedby={ids.detectorsHint}>
        <legend>{t("authoring.accommodations.detectors")}</legend>
        <div className="choice-grid">
          {DETECTOR_NAMES.map((name) => (
            <label key={name} className="choice">
              <input
                type="checkbox"
                checked={value.detectors.includes(name)}
                onChange={(event) =>
                  onChange({
                    ...value,
                    detectors: event.target.checked ? [...value.detectors, name] : value.detectors.filter((item) => item !== name),
                  })
                }
              />
              <span>{t(`authoring.accommodations.detector.${name}`)}</span>
            </label>
          ))}
        </div>
        <small className="muted" id={ids.detectorsHint}>
          {t("authoring.accommodations.detectorsHint")}
        </small>
      </fieldset>
      <div className="field">
        <label htmlFor={ids.note}>{t("authoring.accommodations.note")}</label>
        <textarea
          id={ids.note}
          rows={2}
          maxLength={1000}
          value={value.note}
          aria-describedby={ids.noteHint}
          onChange={(event) => onChange({ ...value, note: event.target.value })}
        />
        <small id={ids.noteHint}>{t("authoring.accommodations.noteHint")}</small>
      </div>
    </fieldset>
  );
}
