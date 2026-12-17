import { useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { Icon } from "../../Icon";
import { EXAM_STEPS, type ExamStep, type StepState } from "./examSteps";

interface ExamStepBarProps {
  value: ExamStep;
  onChange: (step: ExamStep) => void;
  /** Real completeness of each step (the current step is marked separately). */
  states: Record<ExamStep, StepState>;
  /** Steps that need a saved draft (participants, publication of a new exam). */
  disabled?: Partial<Record<ExamStep, boolean>>;
  /** id prefix: tab `${idPrefix}-tab-${step}` controls panel `${idPrefix}-panel-${step}`. */
  idPrefix: string;
}

/**
 * The four steps of an exam «Основное → Правила прокторинга → Участники → Публикация» as WAI-ARIA
 * tabs (arrow keys, Home, End). Done / current / to do is shown by the number or check mark, the
 * frame and the weight — and spelled out for screen readers.
 */
export function ExamStepBar({ value, onChange, states, disabled = {}, idPrefix }: ExamStepBarProps) {
  const { t } = useTranslation();
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const enabled = EXAM_STEPS.filter((step) => !disabled[step]);
  const move = (event: KeyboardEvent<HTMLButtonElement>, step: ExamStep) => {
    const index = enabled.indexOf(step);
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % enabled.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + enabled.length) % enabled.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = enabled.length - 1;
    else return;
    event.preventDefault();
    const target = enabled[next];
    onChange(target);
    refs.current[EXAM_STEPS.indexOf(target)]?.focus();
  };
  return (
    <div className="ap-steps" role="tablist" aria-label={t("adminUi.exam.stepsLabel")}>
      {EXAM_STEPS.map((step, index) => {
        const current = step === value;
        const done = states[step] === "done";
        const state = current ? "current" : done ? "done" : "todo";
        return (
          <button
            key={step}
            ref={(element) => {
              refs.current[index] = element;
            }}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${step}`}
            aria-selected={current}
            aria-controls={`${idPrefix}-panel-${step}`}
            tabIndex={current ? 0 : -1}
            disabled={disabled[step]}
            title={disabled[step] ? t("adminUi.exam.stepNeedsDraft") : undefined}
            className="ap-step"
            data-state={state}
            data-done={done || undefined}
            onClick={() => onChange(step)}
            onKeyDown={(event) => move(event, step)}
          >
            <span className="ap-step-num" aria-hidden="true">
              {done ? <Icon name="check" size={16} strokeWidth={2.4} /> : index + 1}
            </span>
            <span className="ap-step-title">{t(`adminUi.exam.steps.${step}`)}</span>
            <span className="sr-only">
              {" — "}
              {disabled[step] ? t("adminUi.exam.stepNeedsDraft") : done ? t("adminUi.exam.stepDone") : t("adminUi.exam.stepTodo")}
            </span>
          </button>
        );
      })}
    </div>
  );
}
