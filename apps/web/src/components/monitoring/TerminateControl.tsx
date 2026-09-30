import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../lib/errors";
import { Alert } from "../Alert";
import { ConfirmDialog } from "../ConfirmDialog";
import { terminateSession } from "./monitoringApi";

const MIN_REASON = 10;

/** Завершение сессии проктором: подтверждение и обязательная причина (аудит, human-in-the-loop). */
export function TerminateControl({ sessionId, studentName, onTerminated }: { sessionId: string; studentName: string; onTerminated: () => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [tooShort, setTooShort] = useState(false);
  const reasonId = useId();

  const confirm = async () => {
    setTooShort(reason.trim().length < MIN_REASON);
    if (reason.trim().length < MIN_REASON) return;
    setBusy(true);
    setError(null);
    try {
      await terminateSession(sessionId, reason.trim());
      setOpen(false);
      setReason("");
      onTerminated();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="terminate-control" data-live-section="terminate">
      <h4>{t("monitoring.control.terminateTitle")}</h4>
      <p className="muted small">{t("monitoring.control.terminateHint")}</p>
      <button type="button" className="danger" data-live-focus="terminate" onClick={() => setOpen(true)}>
        {t("monitoring.control.terminate")}
      </button>
      <ConfirmDialog
        open={open}
        title={t("monitoring.control.terminateConfirmTitle", { name: studentName })}
        confirmLabel={t("monitoring.control.terminateConfirm")}
        danger
        busy={busy}
        onConfirm={() => void confirm()}
        onCancel={() => setOpen(false)}
      >
        <p>{t("monitoring.control.terminateText")}</p>
        <div className="field">
          <label htmlFor={reasonId}>{t("monitoring.control.terminateReason")}</label>
          <textarea
            id={reasonId}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            rows={3}
            minLength={MIN_REASON}
            maxLength={2000}
            required
            aria-invalid={reason.length > 0 && reason.trim().length < MIN_REASON}
          />
          <small>{t("monitoring.control.terminateReasonHint")}</small>
        </div>
        {tooShort && <Alert tone="error">{t("monitoring.control.terminateReasonTooShort")}</Alert>}
        {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      </ConfirmDialog>
    </div>
  );
}
