import { useTranslation } from "react-i18next";

import { matchingValue } from "../../../lib/answers";
import type { QuestionInputProps } from "./QuestionInputProps";

/**
 * MATCHING: one `<select>` per left item (the question's options); the choices are the
 * server-shuffled `targets`, the value is `{ [leftOptionId]: targetIndex }`.
 */
export function MatchingQuestion({ question, value, onChange, labelId, disabled }: QuestionInputProps) {
  const { t } = useTranslation();
  const current = matchingValue(question, value);

  const update = (leftId: string, raw: string) => {
    const next = { ...current };
    if (raw === "") delete next[leftId];
    else next[leftId] = Number(raw);
    onChange(next);
  };

  return (
    <div className="matching" role="group" aria-labelledby={labelId}>
      {question.options.map((item) => {
        const id = `match-${question.id}-${item.id}`;
        return (
          <div key={item.id} className="matching-row">
            <label htmlFor={id}>
              <span className="sr-only">{t("delivery.matching.for", { item: item.text })}</span>
              <span aria-hidden="true">{item.text}</span>
            </label>
            <select id={id} value={current[item.id] ?? ""} onChange={(event) => update(item.id, event.target.value)} disabled={disabled}>
              <option value="">{t("delivery.matching.select")}</option>
              {question.targets.map((target) => (
                <option key={target.index} value={target.index}>
                  {target.text}
                </option>
              ))}
            </select>
          </div>
        );
      })}
    </div>
  );
}
