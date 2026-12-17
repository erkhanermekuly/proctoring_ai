import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import type { SyncState } from "../../hooks/useAutosave";
import { formatTime } from "../../lib/format";
import type { DeliveryQuestion } from "../../lib/types/delivery";

interface QuestionNavigatorProps {
  questions: DeliveryQuestion[];
  current: number;
  answered: (questionId: string) => boolean;
  syncOf: (questionId: string) => SyncState | null;
  /** «Come back later» marks (local to this browser). */
  flagged?: (questionId: string) => boolean;
  /** When the server last confirmed an answer (ms), null — nothing saved yet. */
  lastSavedAt?: number | null;
  /** Answers waiting to be sent. */
  pending?: number;
  onSelect: (index: number) => void;
}

const MARKS: Partial<Record<SyncState, string>> = { conflict: "▲", rejected: "✕", retrying: "↻", local: "◔", syncing: "◔" };

/**
 * «Questions» card: answered x of y, progress, a 5-column grid (current — gradient, answered —
 * filled, unanswered — outlined, marked — amber dot), the legend and the autosave note with the
 * real time of the last confirmed save. State is also given in each button's accessible name.
 */
export function QuestionNavigator({ questions, current, answered, syncOf, flagged, lastSavedAt = null, pending = 0, onSelect }: QuestionNavigatorProps) {
  const { t, i18n } = useTranslation();
  const answeredCount = questions.filter((question) => answered(question.id)).length;
  const percent = questions.length ? Math.round((answeredCount / questions.length) * 100) : 0;
  const anyAttention = questions.some((question) => {
    const sync = syncOf(question.id);
    return sync === "conflict" || sync === "rejected";
  });

  const handleKey = (event: KeyboardEvent<HTMLOListElement>) => {
    const keys: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    const delta = keys[event.key];
    if (delta === undefined) return;
    event.preventDefault();
    const next = Math.min(questions.length - 1, Math.max(0, current + delta));
    onSelect(next);
    const button = event.currentTarget.querySelectorAll<HTMLButtonElement>("button")[next];
    button?.focus();
  };

  const syncLabel = (sync: SyncState | null): string | null => {
    switch (sync) {
      case "conflict":
        return t("delivery.nav.conflict");
      case "rejected":
        return t("delivery.nav.rejected");
      case "local":
      case "syncing":
      case "retrying":
        return t("delivery.nav.notSynced");
      default:
        return null;
    }
  };

  const saveNote =
    pending > 0
      ? t("student.runner.savePending", { count: pending })
      : lastSavedAt
        ? t("student.runner.lastSave", { time: formatTime(lastSavedAt, i18n.language) })
        : t("student.runner.nothingSaved");

  return (
    <nav className="question-nav" aria-labelledby="question-nav-title">
      <div className="question-nav-head">
        <h2 id="question-nav-title">{t("student.runner.questions")}</h2>
        <p className="question-progress">{t("exam.runner.progress", { answered: answeredCount, total: questions.length })}</p>
      </div>
      <div className="progress" aria-hidden="true">
        <span style={{ width: `${percent}%` }} />
      </div>
      {questions.length > 0 && answeredCount === questions.length && (
        <p className="question-nav-done" role="status">
          {t("student.runner.allAnswered")}
        </p>
      )}
      <ol onKeyDown={handleKey} aria-label={t("exam.runner.navigator")}>
        {questions.map((question, index) => {
          const done = answered(question.id);
          const sync = syncOf(question.id);
          const isCurrent = index === current;
          const isFlagged = flagged?.(question.id) ?? false;
          const parts = [
            t("exam.runner.questionOf", { current: index + 1, total: questions.length }),
            done ? t("exam.runner.answered") : t("exam.runner.unanswered"),
            isFlagged ? t("student.runner.flaggedState") : null,
            syncLabel(sync),
            isCurrent ? t("exam.runner.current") : null,
          ].filter(Boolean);
          const attention = sync === "conflict" || sync === "rejected";
          const mark = sync ? MARKS[sync] : undefined;
          return (
            <li key={question.id}>
              <button
                type="button"
                className={`nav-question${done ? " answered" : ""}${attention ? " conflict" : ""}`}
                aria-current={isCurrent ? "step" : undefined}
                aria-label={parts.join(". ")}
                onClick={() => onSelect(index)}
              >
                <span aria-hidden="true">{index + 1}</span>
                {mark && (
                  <span className="nav-mark" aria-hidden="true">
                    {mark}
                  </span>
                )}
                {isFlagged && <span className="nav-flag" aria-hidden="true" />}
              </button>
            </li>
          );
        })}
      </ol>
      <ul className="question-legend">
        <li>
          <span className="legend-swatch answered" aria-hidden="true" />
          {t("student.runner.legendAnswered")}
        </li>
        <li>
          <span className="legend-swatch" aria-hidden="true" />
          {t("exam.runner.unanswered")}
        </li>
        <li>
          <span className="legend-flag" aria-hidden="true" />
          {t("student.runner.legendFlagged")}
        </li>
        {anyAttention && (
          <li>
            <span className="legend-mark" aria-hidden="true">
              ▲
            </span>
            {t("delivery.nav.attention")}
          </li>
        )}
      </ul>
      <p className="autosave-note">
        {t("student.runner.autosave")} {saveNote}
      </p>
    </nav>
  );
}
