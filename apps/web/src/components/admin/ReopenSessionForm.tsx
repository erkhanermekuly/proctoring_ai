import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../lib/errors";
import { sendJson } from "../../lib/exams/http";
import { Alert } from "../Alert";
import { useMounted } from "../authoring/useMounted";

interface ReopenSessionFormProps {
  sessionId: string;
  onReopened: () => void;
}

/**
 * Administrative reopening of a finished attempt (ТЗ §11): a reason (≥ 10 characters, goes to
 * the audit log) and the time given to the student. The attempt is graded again after the
 * new submission; manual grades are set again.
 */
export function ReopenSessionForm({ sessionId, onReopened }: ReopenSessionFormProps) {
  const { t } = useTranslation();
  const ids = { reason: useId(), minutes: useId(), help: useId() };
  const mounted = useMounted();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [minutes, setMinutes] = useState(15);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/sessions/${encodeURIComponent(sessionId)}/reopen`, "POST", { reason: reason.trim(), minutes });
      if (!mounted.current) return;
      setOpen(false);
      setReason("");
      onReopened();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (!open) {
    return (
      <button type="button" className="secondary small" onClick={() => setOpen(true)}>
        {t("reports.reopen.open")}
      </button>
    );
  }
  return (
    <form className="reopen-form" onSubmit={(event) => void submit(event)}>
      <p className="muted" id={ids.help}>
        {t("reports.reopen.help")}
      </p>
      <div className="field">
        <label htmlFor={ids.reason}>{t("reports.reopen.reason")}</label>
        <textarea
          id={ids.reason}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          minLength={10}
          maxLength={1000}
          required
          rows={3}
          aria-describedby={ids.help}
        />
      </div>
      <div className="field">
        <label htmlFor={ids.minutes}>{t("reports.reopen.minutes")}</label>
        <input
          id={ids.minutes}
          type="number"
          min={1}
          max={600}
          value={minutes}
          onChange={(event) => setMinutes(Number(event.target.value))}
          required
        />
      </div>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy || reason.trim().length < 10}>
          {busy ? t("common.loading") : t("reports.reopen.submit")}
        </button>
        <button type="button" className="secondary" onClick={() => setOpen(false)} disabled={busy}>
          {t("common.cancel")}
        </button>
      </div>
    </form>
  );
}
