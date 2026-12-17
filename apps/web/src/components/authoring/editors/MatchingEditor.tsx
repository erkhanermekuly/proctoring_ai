import { useId } from "react";
import { useTranslation } from "react-i18next";

import { moveItem, newItem, type DraftItem } from "../../../lib/exams/questionDraft";
import { ItemRowControls } from "../ItemRowControls";
import type { EditorProps } from "./EditorProps";

const MAX_ITEMS = 100;

/**
 * MATCHING: left items (options) and targets (`content.targets`); each left item is mapped to
 * one target. Extra targets act as distractors; several items may share a target.
 */
export function MatchingEditor({ draft, onChange, disabled }: EditorProps) {
  const { t } = useTranslation();
  const baseId = useId();

  const setLeft = (options: DraftItem[]) => {
    const matches = Object.fromEntries(Object.entries(draft.matches).filter(([key]) => options.some((item) => item.key === key)));
    onChange({ ...draft, options, matches });
  };
  const setTargets = (targets: DraftItem[]) => {
    const matches = Object.fromEntries(
      Object.entries(draft.matches).filter(([, target]) => targets.some((item) => item.key === target)),
    );
    onChange({ ...draft, targets, matches });
  };
  const targetLabel = (item: DraftItem, index: number) => item.text.trim() || t("authoring.editor.targetNumber", { number: index + 1 });

  return (
    <div className="editor-block matching-editor">
      <p className="muted small-text">
        {t("authoring.editor.matchingHint")}
      </p>
      <div className="matching-columns">
        <fieldset>
          <legend>{t("authoring.editor.matchingLeft")}</legend>
          <ol className="option-rows">
            {draft.options.map((item, index) => {
              const textId = `${baseId}-left-${item.key}`;
              const selectId = `${baseId}-match-${item.key}`;
              const name = item.text.trim() || t("authoring.editor.itemNumber", { number: index + 1 });
              return (
                <li key={item.key} className="match-edit-row">
                  <label className="sr-only" htmlFor={textId}>
                    {t("authoring.editor.matchingLeftItem", { number: index + 1 })}
                  </label>
                  <input
                    id={textId}
                    value={item.text}
                    maxLength={4000}
                    disabled={disabled}
                    onChange={(event) =>
                      setLeft(draft.options.map((option) => (option.key === item.key ? { ...option, text: event.target.value } : option)))
                    }
                  />
                  <span aria-hidden="true">→</span>
                  <label className="sr-only" htmlFor={selectId}>
                    {t("authoring.editor.matchingSelect", { item: name })}
                  </label>
                  <select
                    id={selectId}
                    value={draft.matches[item.key] ?? ""}
                    disabled={disabled}
                    onChange={(event) => onChange({ ...draft, matches: { ...draft.matches, [item.key]: event.target.value } })}
                  >
                    <option value="">{t("authoring.editor.matchingNone")}</option>
                    {draft.targets.map((target, targetIndex) => (
                      <option key={target.key} value={target.key}>
                        {targetLabel(target, targetIndex)}
                      </option>
                    ))}
                  </select>
                  <ItemRowControls
                    label={item.text}
                    index={index}
                    count={draft.options.length}
                    disabled={disabled}
                    onMove={(from, to) => setLeft(moveItem(draft.options, from, to))}
                    onRemove={() => setLeft(draft.options.filter((option) => option.key !== item.key))}
                    removeDisabled={draft.options.length <= 2}
                  />
                </li>
              );
            })}
          </ol>
          <button
            type="button"
            className="secondary small"
            onClick={() => setLeft([...draft.options, newItem()])}
            disabled={disabled || draft.options.length >= MAX_ITEMS}
          >
            {t("authoring.editor.addItem")}
          </button>
        </fieldset>
        <fieldset>
          <legend>{t("authoring.editor.matchingTargets")}</legend>
          <ol className="option-rows">
            {draft.targets.map((target, index) => {
              const inputId = `${baseId}-target-${target.key}`;
              return (
                <li key={target.key} className="option-row">
                  <label className="sr-only" htmlFor={inputId}>
                    {t("authoring.editor.targetNumber", { number: index + 1 })}
                  </label>
                  <input
                    id={inputId}
                    value={target.text}
                    maxLength={4000}
                    disabled={disabled}
                    onChange={(event) =>
                      setTargets(draft.targets.map((item) => (item.key === target.key ? { ...item, text: event.target.value } : item)))
                    }
                  />
                  <ItemRowControls
                    label={target.text}
                    index={index}
                    count={draft.targets.length}
                    disabled={disabled}
                    onRemove={() => setTargets(draft.targets.filter((item) => item.key !== target.key))}
                    removeDisabled={draft.targets.length <= 2}
                  />
                </li>
              );
            })}
          </ol>
          <button
            type="button"
            className="secondary small"
            onClick={() => setTargets([...draft.targets, newItem()])}
            disabled={disabled || draft.targets.length >= MAX_ITEMS}
          >
            {t("authoring.editor.addTarget")}
          </button>
        </fieldset>
      </div>
    </div>
  );
}
