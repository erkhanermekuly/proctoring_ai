import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../lib/errors";
import { Alert } from "../Alert";
import { submitAppeal } from "./appealsApi";

const MIN_RATIONALE = 10;

/** Форма апелляции студента: пояснение своими словами (≥ 10 символов). */
export function StudentAppealForm({ incidentId, onSubmitted }: { incidentId: string; onSubmitted: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const rationaleId = useId();
  const hintId = useId();
  const tooShort = rationale.trim().length < MIN_RATIONALE;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (tooShort) return;
    setBusy(true);
    setError(null);
    try {
      await submitAppeal(incidentId, rationale.trim());
      setOpen(false);
      onSubmitted();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button type="button" className="secondary small" onClick={() => setOpen(true)}>
        {t("appeals.student.appeal")}
      </button>
    );
  }
  return (
    <form className="inline-form" onSubmit={(event) => void submit(event)}>
      <div className="field">
        <label htmlFor={rationaleId}>{t("appeals.student.rationaleLabel")}</label>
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
        <small id={hintId}>{t("appeals.student.rationaleHint")}</small>
      </div>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="step-actions">
        <button type="submit" className="btn btn-primary" disabled={busy || tooShort}>
          {busy ? t("common.loading") : t("appeals.student.submit")}
        </button>
        <button type="button" className="secondary" onClick={() => setOpen(false)} disabled={busy}>
          {t("common.cancel")}
        </button>
      </div>
    </form>
  );
}
