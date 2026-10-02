import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../lib/errors";
import { Alert } from "../Alert";
import { reviewIdentity } from "./monitoringApi";

interface IdentityReviewFormProps {
  sessionId: string;
  checkId: string;
  onReviewed: () => void;
}

/** Решение по снимку: подтвердить или отклонить с обоснованием (попадает в аудит). */
export function IdentityReviewForm({ sessionId, checkId, onReviewed }: IdentityReviewFormProps) {
  const { t } = useTranslation();
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const rationaleId = useId();
  const hintId = useId();
  const tooShort = rationale.trim().length < 3;

  const decide = async (decision: "VERIFIED" | "REJECTED") => {
    setBusy(true);
    setError(null);
    try {
      await reviewIdentity(sessionId, checkId, decision, rationale.trim());
      setRationale("");
      onReviewed();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
  };

  return (
    <form className="inline-form" onSubmit={onSubmit}>
      <div className="field">
        <label htmlFor={rationaleId}>{t("monitoring.identityReview.rationale")}</label>
        <textarea
          id={rationaleId}
          value={rationale}
          onChange={(event) => setRationale(event.target.value)}
          rows={2}
          minLength={3}
          maxLength={2000}
          aria-describedby={hintId}
        />
        <small id={hintId}>{t("monitoring.identityReview.rationaleHint")}</small>
      </div>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="step-actions">
        <button type="button" className="btn btn-primary" disabled={busy || tooShort} onClick={() => void decide("VERIFIED")}>
          {t("monitoring.identityReview.verify")}
        </button>
        <button type="button" className="secondary" disabled={busy || tooShort} onClick={() => void decide("REJECTED")}>
          {t("monitoring.identityReview.reject")}
        </button>
      </div>
    </form>
  );
}
