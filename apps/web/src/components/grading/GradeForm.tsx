import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { parseNumber } from "../../lib/exams/questionDraft";
import { sendJson } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import { formatNumber } from "../../lib/format";
import type { GradingItem, ManualGradeResult } from "../../lib/types/exams";
import { Alert } from "../Alert";
import { useMounted } from "../authoring/useMounted";

interface GradeFormProps {
  sessionId: string;
  item: GradingItem;
  onSaved: (result: ManualGradeResult) => void;
  /** Overriding an automatic result requires a comment (reason is audited). */
  override?: boolean;
}

/** Points (0…max, comma or dot) and a comment; Enter in the points field or Ctrl+Enter saves. */
export function GradeForm({ sessionId, item, onSaved, override = false }: GradeFormProps) {
  const { t, i18n } = useTranslation();
  const ids = { points: useId(), pointsHint: useId(), comment: useId(), commentHint: useId() };
  const mounted = useMounted();
  const [points, setPoints] = useState(item.awarded_points === null ? "" : String(item.awarded_points));
  const [comment, setComment] = useState(item.grader_comment ?? "");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const max = formatNumber(item.max_points, i18n.language);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = parseNumber(points);
    if (!(value >= 0 && value <= item.max_points)) {
      setProblem(t("gradingPage.pointsInvalid", { max }));
      return;
    }
    if (override && !comment.trim()) {
      setProblem(t("gradingPage.overrideReason"));
      return;
    }
    setProblem("");
    setBusy(true);
    setError(null);
    try {
      const result = await sendJson<ManualGradeResult>(`/sessions/${sessionId}/answers/${item.question_id}/grade`, "PATCH", {
        awarded_points: value,
        comment: comment.trim() || null,
      });
      if (mounted.current) onSaved(result);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <form className="grade-form" onSubmit={(event) => void submit(event)} noValidate>
      <div className="grade-points">
        <div className="field">
          <label htmlFor={ids.points}>{t("gradingPage.points", { max })}</label>
          <input
            id={ids.points}
            inputMode="decimal"
            value={points}
            aria-describedby={ids.pointsHint}
            aria-invalid={problem ? true : undefined}
            onChange={(event) => setPoints(event.target.value)}
            autoComplete="off"
          />
          <small id={ids.pointsHint}>{t("gradingPage.pointsHint", { max })}</small>
        </div>
        <div className="button-row">
          <button type="button" className="secondary small" onClick={() => setPoints("0")}>
            {t("gradingPage.zero")}
          </button>
          <button type="button" className="secondary small" onClick={() => setPoints(String(item.max_points))}>
            {t("gradingPage.full", { max })}
          </button>
        </div>
      </div>
      <div className="field">
        <label htmlFor={ids.comment}>{override ? t("gradingPage.reason") : t("gradingPage.comment")}</label>
        <textarea
          id={ids.comment}
          rows={3}
          maxLength={5000}
          value={comment}
          aria-describedby={ids.commentHint}
          onChange={(event) => setComment(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <small id={ids.commentHint}>{t("gradingPage.submitHint")}</small>
      </div>
      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <button type="submit" className="btn btn-primary" disabled={busy}>
        {busy ? t("common.loading") : override ? t("gradingPage.saveOverride") : t("gradingPage.save")}
      </button>
    </form>
  );
}
