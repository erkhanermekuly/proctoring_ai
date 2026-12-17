import { useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../lib/errors";
import { uuid } from "../../lib/uuid";
import { Alert } from "../Alert";
import { resolveAppeal } from "./appealsApi";

const MIN_RATIONALE = 10;
const DECISIONS = ["OVERTURNED", "UPHELD"] as const;
type AppealDecision = (typeof DECISIONS)[number];

/**
 * Решение комиссии: оставить в силе (UPHELD) или отменить (OVERTURNED) с обоснованием.
 * Вариант не выбран заранее: решение — осознанный выбор человека, без него сохранить нельзя.
 */
export function AppealDecisionForm({ appealId, onResolved }: { appealId: string; onResolved: () => void }) {
  const { t } = useTranslation();
  const [decision, setDecision] = useState<AppealDecision | null>(null);
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const key = useRef<string | null>(null);
  const rationaleId = useId();
  const hintId = useId();
  const choiceHintId = useId();
  const tooShort = rationale.trim().length < MIN_RATIONALE;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (tooShort || decision === null) return;
    key.current ??= uuid();
    setBusy(true);
    setError(null);
    try {
      await resolveAppeal(appealId, decision, rationale.trim(), key.current);
      key.current = null;
      onResolved();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="review-form" onSubmit={(event) => void submit(event)}>
      <fieldset aria-describedby={choiceHintId}>
        <legend>{t("appeals.decision")}</legend>
        {DECISIONS.map((option) => (
          <label key={option} className="choice">
            <input
              type="radio"
              name={`appeal-${appealId}`}
              value={option}
              checked={decision === option}
              onChange={() => setDecision(option)}
              required
            />
            <span>{t(`appeals.decisionOption.${option}`)}</span>
          </label>
        ))}
        <small id={choiceHintId}>{t("appeals.decisionHint")}</small>
      </fieldset>
      <div className="field">
        <label htmlFor={rationaleId}>{t("appeals.resolutionRationale")}</label>
        <textarea
          id={rationaleId}
          value={rationale}
          onChange={(event) => setRationale(event.target.value)}
          rows={4}
          minLength={MIN_RATIONALE}
          maxLength={5000}
          required
          aria-describedby={hintId}
          aria-invalid={rationale.length > 0 && tooShort}
        />
        <small id={hintId}>{t("appeals.resolutionHint")}</small>
      </div>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <button type="submit" className="btn btn-primary" disabled={busy || tooShort || decision === null}>
        {busy ? t("common.loading") : t("appeals.submitDecision")}
      </button>
    </form>
  );
}
