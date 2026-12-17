import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import type { AnswerError, SyncState } from "../../hooks/useAutosave";
import { isAnswered, offersClearButton } from "../../lib/answers";
import type { DeliveryLimits, DeliveryQuestion } from "../../lib/types/delivery";
import { Icon } from "../Icon";
import { AnswerErrorNote } from "./AnswerErrorNote";
import { QuestionAttachments } from "./QuestionAttachments";
import { SyncBadge } from "./SyncBadge";
import { ChoiceQuestion } from "./questions/ChoiceQuestion";
import { FileQuestion } from "./questions/FileQuestion";
import { MatchingQuestion } from "./questions/MatchingQuestion";
import { NumericQuestion } from "./questions/NumericQuestion";
import { OrderingQuestion } from "./questions/OrderingQuestion";
import type { QuestionInputProps } from "./questions/QuestionInputProps";
import { TextQuestion } from "./questions/TextQuestion";

interface QuestionCardProps {
  sessionId: string;
  question: DeliveryQuestion;
  number: number;
  total: number;
  value: unknown;
  sync: SyncState | null;
  error?: AnswerError;
  onChange: (value: unknown) => void;
  onReload?: () => void;
  disabled?: boolean;
  limits: DeliveryLimits;
  /** Marked «come back later» (local reminder). */
  flagged?: boolean;
}

const FOCUSABLE = "input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)";

function renderInput(props: QuestionInputProps) {
  switch (props.question.question_type) {
    case "SINGLE_CHOICE":
    case "MULTIPLE_CHOICE":
    case "TRUE_FALSE":
      return <ChoiceQuestion {...props} />;
    case "NUMERIC":
      return <NumericQuestion {...props} />;
    case "MATCHING":
      return <MatchingQuestion {...props} />;
    case "ORDERING":
      return <OrderingQuestion {...props} />;
    case "IMAGE_FILE":
      return <FileQuestion {...props} />;
    default:
      return <TextQuestion {...props} />;
  }
}

export function QuestionCard({ sessionId, question, number, total, value, sync, error, onChange, onReload, disabled, limits, flagged = false }: QuestionCardProps) {
  const { t } = useTranslation();
  const labelId = `prompt-${question.id}`;
  const type = question.question_type;
  const answerRef = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  const clearable = offersClearButton(type, value);

  // The clear button disappears together with the answer: keep keyboard focus in the question.
  useEffect(() => {
    if (!refocus.current || isAnswered(value)) return;
    refocus.current = false;
    answerRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  }, [value]);

  const clear = () => {
    refocus.current = true;
    onChange(null);
  };

  const hint = t(`questions.hints.${type}`, { defaultValue: "" });
  return (
    <article className="question-card" aria-labelledby={labelId}>
      <div className="question-meta">
        <span className="eyebrow">{t("exam.runner.questionOf", { current: number, total })}</span>
        <span className="question-points">{t("delivery.points", { count: question.points })}</span>
        <span className="question-type">{t(`questions.types.${type}`, { defaultValue: type })}</span>
        {flagged && (
          <span className="question-flagged">
            <Icon name="flag" size={14} />
            {t("student.runner.flaggedState")}
          </span>
        )}
        {sync && <SyncBadge state={sync} />}
      </div>
      <h2 id={labelId} className="question-prompt">
        {question.prompt}
      </h2>
      <QuestionAttachments attachments={question.attachments ?? []} number={number} onReload={onReload} />
      {hint && <p className="muted question-hint">{hint}</p>}
      <div ref={answerRef} className="question-answer">
        {renderInput({ question, value, onChange, labelId, number, disabled, sessionId, limits })}
      </div>
      {clearable && (
        <div className="answer-actions">
          <button type="button" className="text-button" data-testid="answer-clear" onClick={clear} disabled={disabled}>
            {t("questions.clear")}
          </button>
        </div>
      )}
      {sync === "rejected" && error && <AnswerErrorNote error={error} maxBytes={limits.answer_value_max_bytes} />}
    </article>
  );
}
