import { forwardRef, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { describeCorrect } from "../../lib/exams/answerDisplay";
import { formatNumber } from "../../lib/format";
import type { GradingItem, ManualGradeResult } from "../../lib/types/exams";
import { AnswerView } from "./AnswerView";
import { GradeForm } from "./GradeForm";

interface GradingItemCardProps {
  sessionId: string;
  item: GradingItem;
  total: number;
  onGraded: (item: GradingItem, result: ManualGradeResult) => void;
}

function stateLabel(item: GradingItem): "pending" | "correct" | "incorrect" | "partial" | "unanswered" {
  if (!item.answered) return "unanswered";
  if (item.requires_manual_grading) return "pending";
  if (item.awarded_points !== null && item.awarded_points >= item.max_points) return "correct";
  if (item.awarded_points !== null && item.awarded_points > 0) return "partial";
  return "incorrect";
}

/** One question of the attempt: prompt, answer, correct answer, result and grading form. */
export const GradingItemCard = forwardRef<HTMLHeadingElement, GradingItemCardProps>(function GradingItemCard(
  { sessionId, item, total, onGraded },
  headingRef,
) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const [overriding, setOverriding] = useState(false);
  const correct = describeCorrect(item, item.correct_answer, t);
  const state = stateLabel(item);
  const points =
    item.awarded_points === null
      ? t("gradingPage.notGraded")
      : t("gradingPage.pointsOf", { points: formatNumber(item.awarded_points, i18n.language), max: formatNumber(item.max_points, i18n.language) });

  return (
    <article className="content-card grading-item" aria-labelledby={headingId}>
      <header className="grading-item-header">
        <h3 id={headingId} ref={headingRef} tabIndex={-1}>
          {t("gradingPage.questionOf", { number: item.number, total })}
        </h3>
        <span className="muted">
          {t(`questions.types.${item.question_type}`, { defaultValue: item.question_type })} ·{" "}
          {t("gradingPage.maxPoints", { max: formatNumber(item.max_points, i18n.language) })}
        </span>
        <span className={`badge ${state === "pending" ? "warning" : state === "correct" ? "success" : "neutral"}`}>
          {t(`gradingPage.state.${state}`)}
        </span>
        {item.overridden && <span className="badge info">✎ {t("gradingPage.overridden")}</span>}
      </header>
      <div className="prompt-text preserve-lines">{item.prompt}</div>
      {item.attachments.length > 0 && (
        <ul className="attachment-grid compact">
          {item.attachments.map((attachment) => (
            <li key={attachment.id}>
              {attachment.url && <img src={attachment.url} alt={t("authoring.attachments.alt", { name: attachment.filename })} />}
            </li>
          ))}
        </ul>
      )}
      <div className="grading-columns">
        <section>
          <h4>{t("gradingPage.studentAnswer")}</h4>
          <AnswerView item={item} />
        </section>
        {correct.length > 0 && (
          <section>
            <h4>{t("gradingPage.correctAnswer")}</h4>
            {correct.length === 1 ? (
              <p className="answer-text">{correct[0]}</p>
            ) : (
              <ul className="answer-lines">
                {correct.map((line, index) => (
                  <li key={`${index}-${line}`}>{line}</li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
      <p className="grading-result">
        <b>{t("gradingPage.result")}:</b> {points}
        {item.grader_comment && (
          <span className="block muted">
            {t("gradingPage.commentShown")}: {item.grader_comment}
          </span>
        )}
      </p>
      {item.answered && item.manual && (
        <GradeForm key={`${item.question_id}-${item.graded_at ?? ""}`} sessionId={sessionId} item={item} onSaved={(result) => onGraded(item, result)} />
      )}
      {item.answered && !item.manual && (
        <div className="override">
          <button type="button" className="secondary small" aria-expanded={overriding} onClick={() => setOverriding((value) => !value)}>
            {t("gradingPage.override")}
          </button>
          {overriding && (
            <>
              <p className="muted small-text">{t("gradingPage.overrideHint")}</p>
              <GradeForm
                sessionId={sessionId}
                item={item}
                override
                onSaved={(result) => {
                  setOverriding(false);
                  onGraded(item, result);
                }}
              />
            </>
          )}
        </div>
      )}
    </article>
  );
});
