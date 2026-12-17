import { useTranslation } from "react-i18next";

import { orderedOptions } from "../../../lib/answers";
import type { QuestionInputProps } from "./QuestionInputProps";

/**
 * ORDERING: move up/down buttons; value is the ordered list of option ids. The initial
 * order is the server's (always shuffled), never the author's; the student can also accept
 * the order shown as the answer.
 */
export function OrderingQuestion({ question, value, onChange, labelId, disabled }: QuestionInputProps) {
  const { t } = useTranslation();
  const items = orderedOptions(question, value);
  const answered = Array.isArray(value) && value.length > 0;

  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    const next = items.map((item) => item.id);
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };

  return (
    <div className="ordering-answer">
      <ol className="ordering" aria-labelledby={labelId}>
        {items.map((item, index) => (
          <li key={item.id} className="ordering-row">
            <span className="ordering-position" aria-hidden="true">
              {index + 1}
            </span>
            <span className="sr-only">{t("delivery.ordering.position", { position: index + 1, total: items.length })}</span>
            <span className="grow">{item.text}</span>
            <button
              type="button"
              className="icon-button"
              onClick={() => move(index, -1)}
              disabled={disabled || index === 0}
              aria-label={t("questions.moveUp", { item: item.text })}
            >
              <span aria-hidden="true">↑</span>
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={() => move(index, 1)}
              disabled={disabled || index === items.length - 1}
              aria-label={t("questions.moveDown", { item: item.text })}
            >
              <span aria-hidden="true">↓</span>
            </button>
          </li>
        ))}
      </ol>
      {!answered && (
        <p className="ordering-accept">
          <button type="button" className="secondary small" onClick={() => onChange(items.map((item) => item.id))} disabled={disabled}>
            {t("delivery.ordering.accept")}
          </button>
          <span className="muted small-text">{t("delivery.ordering.acceptHint")}</span>
        </p>
      )}
    </div>
  );
}
