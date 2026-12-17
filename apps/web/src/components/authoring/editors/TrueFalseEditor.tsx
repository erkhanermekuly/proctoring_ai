import { useId } from "react";
import { useTranslation } from "react-i18next";

import type { EditorProps } from "./EditorProps";

/** TRUE_FALSE: the correct statement value (no options). */
export function TrueFalseEditor({ draft, onChange, disabled }: EditorProps) {
  const { t } = useTranslation();
  const name = useId();
  return (
    <fieldset className="editor-block">
      <legend>{t("authoring.editor.correctAnswer")}</legend>
      <div className="choice-row">
        {[true, false].map((value) => (
          <label key={String(value)} className="choice">
            <input
              type="radio"
              name={name}
              checked={draft.trueFalse === value}
              onChange={() => onChange({ ...draft, trueFalse: value })}
              disabled={disabled}
            />
            <span>{value ? t("questions.true") : t("questions.false")}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
