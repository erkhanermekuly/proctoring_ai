import { useTranslation } from "react-i18next";

import { Icon } from "../../Icon";
import type { QuestionInputProps } from "./QuestionInputProps";

/** A, B, C … for the option cards (after Z: AA, AB …). */
function optionKey(index: number): string {
  const letter = String.fromCharCode(65 + (index % 26));
  return index < 26 ? letter : `${String.fromCharCode(64 + Math.floor(index / 26))}${letter}`;
}

interface OptionCardProps {
  type: "radio" | "checkbox";
  name: string;
  value: string;
  index: number;
  text: string;
  checked: boolean;
  onChange: () => void;
}

/**
 * One option as a large card: a native input over the whole card (keyboard, screen readers and
 * the accessible name stay those of the input), the letter key, the text and a check mark when
 * selected (selection is shown by the mark and the border, not by colour alone).
 */
function OptionCard({ type, name, value, index, text, checked, onChange }: OptionCardProps) {
  return (
    <label className={`choice option-card${checked ? " selected" : ""}`}>
      <input className="option-input" type={type} name={name} value={value} checked={checked} onChange={onChange} />
      <b className="option-key" aria-hidden="true">
        {optionKey(index)}
      </b>
      <span>{text}</span>
      <i className="option-check" aria-hidden="true">
        {checked && <Icon name="check" size={18} strokeWidth={2.4} />}
      </i>
    </label>
  );
}

/**
 * SINGLE_CHOICE (radio → option id), MULTIPLE_CHOICE (checkboxes → option ids) and
 * TRUE_FALSE (radio → boolean). Options are shown exactly in the server's order.
 */
export function ChoiceQuestion({ question, value, onChange, labelId, disabled }: QuestionInputProps) {
  const { t } = useTranslation();
  const type = question.question_type;
  const name = `q-${question.id}`;

  if (type === "TRUE_FALSE") {
    // Canonical value is a boolean; TRUE_FALSE has no options of its own.
    const choices = [
      { key: "true", flag: true, text: t("delivery.trueFalse.true") },
      { key: "false", flag: false, text: t("delivery.trueFalse.false") },
    ];
    return (
      <fieldset className="choice-list option-list" aria-labelledby={labelId} disabled={disabled}>
        <legend className="sr-only">{t("questions.types.TRUE_FALSE")}</legend>
        {choices.map((choice, index) => (
          <OptionCard
            key={choice.key}
            type="radio"
            name={name}
            value={choice.key}
            index={index}
            text={choice.text}
            checked={value === choice.flag}
            onChange={() => onChange(choice.flag)}
          />
        ))}
      </fieldset>
    );
  }

  if (type === "MULTIPLE_CHOICE") {
    const selected = new Set(Array.isArray(value) ? (value as unknown[]).map(String) : []);
    const toggle = (id: string) => {
      const next = new Set(selected);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      onChange(question.options.filter((option) => next.has(option.id)).map((option) => option.id));
    };
    return (
      <fieldset className="choice-list option-list multiple" aria-labelledby={labelId} disabled={disabled}>
        <legend className="sr-only">{t("questions.types.MULTIPLE_CHOICE")}</legend>
        {question.options.map((option, index) => (
          <OptionCard
            key={option.id}
            type="checkbox"
            name={name}
            value={option.id}
            index={index}
            text={option.text}
            checked={selected.has(option.id)}
            onChange={() => toggle(option.id)}
          />
        ))}
      </fieldset>
    );
  }

  return (
    <fieldset className="choice-list option-list" aria-labelledby={labelId} disabled={disabled}>
      <legend className="sr-only">{t("questions.types.SINGLE_CHOICE")}</legend>
      {question.options.map((option, index) => (
        <OptionCard
          key={option.id}
          type="radio"
          name={name}
          value={option.id}
          index={index}
          text={option.text}
          checked={value === option.id}
          onChange={() => onChange(option.id)}
        />
      ))}
    </fieldset>
  );
}
