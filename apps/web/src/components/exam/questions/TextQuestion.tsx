import { useTranslation } from "react-i18next";

import type { QuestionInputProps } from "./QuestionInputProps";

/** SHORT_TEXT, FILL_IN_THE_BLANK (single line) and ESSAY (multi-line). */
export function TextQuestion({ question, value, onChange, labelId, number, disabled }: QuestionInputProps) {
  const { t } = useTranslation();
  const text = typeof value === "string" ? value : "";
  const id = `answer-${question.id}`;
  const label = t("questions.answerLabel", { number });
  const custom = question.content_json?.placeholder;
  const placeholder = typeof custom === "string" && custom ? custom : t("questions.textPlaceholder");
  if (question.question_type === "ESSAY") {
    return (
      <div className="text-answer">
        <label htmlFor={id} className="sr-only">
          {label}
        </label>
        <textarea
          id={id}
          aria-describedby={labelId}
          rows={10}
          value={text}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          spellCheck={false}
        />
      </div>
    );
  }
  return (
    <div className="text-answer">
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <input
        id={id}
        type="text"
        aria-describedby={labelId}
        value={text}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
      />
    </div>
  );
}
