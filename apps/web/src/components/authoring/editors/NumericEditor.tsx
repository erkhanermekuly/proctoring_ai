import { useId } from "react";
import { useTranslation } from "react-i18next";

import type { EditorProps } from "./EditorProps";

/** NUMERIC: correct number, tolerance (±) and an optional unit shown to students. */
export function NumericEditor({ draft, onChange, disabled }: EditorProps) {
  const { t } = useTranslation();
  const valueId = useId();
  const toleranceId = useId();
  const unitId = useId();
  const hintId = useId();
  return (
    <fieldset className="editor-block" aria-describedby={hintId}>
      <legend>{t("authoring.editor.correctAnswer")}</legend>
      <p className="muted small-text" id={hintId}>
        {t("authoring.editor.numericHint")}
      </p>
      <div className="field-grid three">
        <div className="field">
          <label htmlFor={valueId}>{t("authoring.editor.numericValue")}</label>
          <input
            id={valueId}
            inputMode="decimal"
            value={draft.numeric}
            onChange={(event) => onChange({ ...draft, numeric: event.target.value })}
            disabled={disabled}
            autoComplete="off"
          />
        </div>
        <div className="field">
          <label htmlFor={toleranceId}>{t("authoring.editor.tolerance")}</label>
          <input
            id={toleranceId}
            inputMode="decimal"
            value={draft.tolerance}
            onChange={(event) => onChange({ ...draft, tolerance: event.target.value })}
            disabled={disabled}
            autoComplete="off"
          />
        </div>
        <div className="field">
          <label htmlFor={unitId}>{t("authoring.editor.unit")}</label>
          <input
            id={unitId}
            value={draft.unit}
            maxLength={32}
            onChange={(event) => onChange({ ...draft, unit: event.target.value })}
            disabled={disabled}
            autoComplete="off"
          />
        </div>
      </div>
    </fieldset>
  );
}
