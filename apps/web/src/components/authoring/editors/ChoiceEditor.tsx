import { useId } from "react";
import { useTranslation } from "react-i18next";

import { moveItem, newItem, type DraftItem } from "../../../lib/exams/questionDraft";
import { ItemRowControls } from "../ItemRowControls";
import type { EditorProps } from "./EditorProps";

const MAX_OPTIONS = 100;

/** SINGLE_CHOICE (radio) and MULTIPLE_CHOICE (checkbox): options and the correct ones. */
export function ChoiceEditor({ draft, onChange, disabled }: EditorProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const hintId = useId();
  const multiple = draft.type === "MULTIPLE_CHOICE";

  const setOptions = (options: DraftItem[]) =>
    onChange({ ...draft, options, correct: draft.correct.filter((key) => options.some((item) => item.key === key)) });
  const toggle = (key: string) => {
    if (!multiple) {
      onChange({ ...draft, correct: [key] });
      return;
    }
    const correct = draft.correct.includes(key) ? draft.correct.filter((item) => item !== key) : [...draft.correct, key];
    onChange({ ...draft, correct });
  };

  return (
    <fieldset className="editor-block" aria-describedby={hintId}>
      <legend>{t(multiple ? "authoring.editor.optionsMultiple" : "authoring.editor.optionsSingle")}</legend>
      <p className="muted small-text" id={hintId}>
        {t(multiple ? "authoring.editor.optionsMultipleHint" : "authoring.editor.optionsSingleHint")}
      </p>
      <ol className="option-rows">
        {draft.options.map((item, index) => {
          const inputId = `${baseId}-${item.key}`;
          const isCorrect = draft.correct.includes(item.key);
          const name = item.text.trim() || t("authoring.editor.itemNumber", { number: index + 1 });
          return (
            <li key={item.key} className={`option-row${isCorrect ? " is-correct" : ""}`}>
              <input
                type={multiple ? "checkbox" : "radio"}
                name={`${baseId}-correct`}
                checked={isCorrect}
                onChange={() => toggle(item.key)}
                disabled={disabled}
                aria-label={t("authoring.editor.markCorrect", { item: name })}
              />
              <label className="sr-only" htmlFor={inputId}>
                {t("authoring.editor.optionText", { number: index + 1 })}
              </label>
              <input
                id={inputId}
                value={item.text}
                maxLength={4000}
                disabled={disabled}
                onChange={(event) =>
                  setOptions(draft.options.map((option) => (option.key === item.key ? { ...option, text: event.target.value } : option)))
                }
              />
              {isCorrect && <span className="badge success correct-mark">✓ {t("authoring.editor.correctMark")}</span>}
              <ItemRowControls
                label={item.text}
                index={index}
                count={draft.options.length}
                disabled={disabled}
                onMove={(from, to) => setOptions(moveItem(draft.options, from, to))}
                onRemove={() => setOptions(draft.options.filter((option) => option.key !== item.key))}
                removeDisabled={draft.options.length <= 2}
              />
            </li>
          );
        })}
      </ol>
      <button
        type="button"
        className="secondary small"
        onClick={() => setOptions([...draft.options, newItem()])}
        disabled={disabled || draft.options.length >= MAX_OPTIONS}
      >
        {t("authoring.editor.addOption")}
      </button>
    </fieldset>
  );
}
