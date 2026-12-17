import { useId } from "react";
import { useTranslation } from "react-i18next";

import type { EditorProps } from "./EditorProps";

/** FILL_IN_THE_BLANK: accepted alternatives (trimmed) and case sensitivity. */
export function FillBlankEditor({ draft, onChange, disabled }: EditorProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const hintId = useId();
  const setAlternative = (index: number, text: string) =>
    onChange({ ...draft, alternatives: draft.alternatives.map((item, position) => (position === index ? text : item)) });
  return (
    <fieldset className="editor-block" aria-describedby={hintId}>
      <legend>{t("authoring.editor.alternatives")}</legend>
      <p className="muted small-text" id={hintId}>
        {t("authoring.editor.alternativesHint")}
      </p>
      <ol className="option-rows">
        {draft.alternatives.map((item, index) => {
          const inputId = `${baseId}-${index}`;
          return (
            <li key={inputId} className="option-row">
              <label className="sr-only" htmlFor={inputId}>
                {t("authoring.editor.alternativeNumber", { number: index + 1 })}
              </label>
              <input id={inputId} value={item} maxLength={500} onChange={(event) => setAlternative(index, event.target.value)} disabled={disabled} />
              <button
                type="button"
                className="icon-button"
                onClick={() => onChange({ ...draft, alternatives: draft.alternatives.filter((_, position) => position !== index) })}
                disabled={disabled || draft.alternatives.length <= 1}
                aria-label={t("authoring.editor.removeAlternative", { number: index + 1 })}
                title={t("authoring.editor.removeAlternative", { number: index + 1 })}
              >
                <span aria-hidden="true">✕</span>
              </button>
            </li>
          );
        })}
      </ol>
      <div className="editor-actions">
        <button
          type="button"
          className="secondary small"
          onClick={() => onChange({ ...draft, alternatives: [...draft.alternatives, ""] })}
          disabled={disabled || draft.alternatives.length >= 50}
        >
          {t("authoring.editor.addAlternative")}
        </button>
        <label className="choice compact">
          <input
            type="checkbox"
            checked={draft.caseSensitive}
            onChange={(event) => onChange({ ...draft, caseSensitive: event.target.checked })}
            disabled={disabled}
          />
          <span>{t("authoring.editor.caseSensitive")}</span>
        </label>
      </div>
    </fieldset>
  );
}
