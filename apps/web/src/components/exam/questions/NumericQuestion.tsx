import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type { QuestionInputProps } from "./QuestionInputProps";

/** NUMERIC: keeps the raw text locally and emits a number (or null) upstream. */
export function NumericQuestion({ question, value, onChange, labelId, number, disabled }: QuestionInputProps) {
  const { t } = useTranslation();
  const [text, setText] = useState(() => (typeof value === "number" ? String(value) : ""));
  useEffect(() => {
    if (typeof value === "number" && Number(text) !== value) setText(String(value));
    if ((value === null || value === undefined) && text !== "" && Number.isFinite(Number(text))) setText("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const id = `answer-${question.id}`;
  const content = question.content_json ?? {};
  const tolerance = content.tolerance;
  const unit = typeof content.unit === "string" ? content.unit : "";
  return (
    <div className="text-answer numeric">
      <label htmlFor={id} className="sr-only">
        {t("questions.answerLabel", { number })}
      </label>
      <div className="numeric-input">
        <input
          id={id}
          type="number"
          inputMode="decimal"
          step="any"
          aria-describedby={labelId}
          value={text}
          placeholder={t("questions.numericPlaceholder")}
          disabled={disabled}
          onChange={(event) => {
            const raw = event.target.value;
            setText(raw);
            const parsed = Number(raw);
            onChange(raw.trim() === "" || !Number.isFinite(parsed) ? null : parsed);
          }}
        />
        {unit && <span className="numeric-unit">{unit}</span>}
      </div>
      {typeof tolerance === "number" && tolerance > 0 && (
        <small className="muted">{t("delivery.numeric.tolerance", { value: tolerance })}</small>
      )}
    </div>
  );
}
