import { useId } from "react";
import { useTranslation } from "react-i18next";

import { moveItem, newItem, type DraftItem } from "../../../lib/exams/questionDraft";
import { ItemRowControls } from "../ItemRowControls";
import type { EditorProps } from "./EditorProps";

const MAX_ITEMS = 100;

/**
 * ORDERING: the author lists the items in the correct order (buttons move them, no drag and
 * drop); students always receive them shuffled by the server.
 */
export function OrderingEditor({ draft, onChange, disabled }: EditorProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const hintId = useId();
  const setItems = (options: DraftItem[]) => onChange({ ...draft, options });

  return (
    <fieldset className="editor-block" aria-describedby={hintId}>
      <legend>{t("authoring.editor.orderingItems")}</legend>
      <p className="muted small-text" id={hintId}>
        {t("authoring.editor.orderingHint")}
      </p>
      <ol className="option-rows ordered">
        {draft.options.map((item, index) => {
          const inputId = `${baseId}-${item.key}`;
          return (
            <li key={item.key} className="option-row">
              <span className="order-number" aria-hidden="true">
                {index + 1}
              </span>
              <label className="sr-only" htmlFor={inputId}>
                {t("authoring.editor.orderingPosition", { number: index + 1 })}
              </label>
              <input
                id={inputId}
                value={item.text}
                maxLength={4000}
                disabled={disabled}
                onChange={(event) =>
                  setItems(draft.options.map((option) => (option.key === item.key ? { ...option, text: event.target.value } : option)))
                }
              />
              <ItemRowControls
                label={item.text}
                index={index}
                count={draft.options.length}
                disabled={disabled}
                onMove={(from, to) => setItems(moveItem(draft.options, from, to))}
                onRemove={() => setItems(draft.options.filter((option) => option.key !== item.key))}
                removeDisabled={draft.options.length <= 2}
              />
            </li>
          );
        })}
      </ol>
      <button
        type="button"
        className="secondary small"
        onClick={() => setItems([...draft.options, newItem()])}
        disabled={disabled || draft.options.length >= MAX_ITEMS}
      >
        {t("authoring.editor.addItem")}
      </button>
    </fieldset>
  );
}
