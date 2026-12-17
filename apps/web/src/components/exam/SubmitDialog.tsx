import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";

import type { ExamSubmitApi } from "../../hooks/useExamSubmit";
import { describeError } from "../../lib/errors";

interface SubmitDialogProps {
  submit: ExamSubmitApi;
  unanswered: number;
  pending: number;
  /** Questions marked «come back later». */
  flagged?: number;
}

/**
 * Final submission. Initial focus is on "back to the exam" (the irreversible action is never
 * the default); saving can be cancelled; unsynced answers require an explicit choice.
 */
export function SubmitDialog({ submit, unanswered, pending, flagged = 0 }: SubmitDialogProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const { phase, lastFlush, error, cancel, confirm, submitAnyway } = submit;
  const open = phase !== "idle";
  const busy = phase === "saving" || phase === "submitting";

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    } else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (phase === "confirm" || phase === "unsynced" || phase === "failed") backRef.current?.focus();
  }, [phase]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const onCancel = (event: Event) => {
      event.preventDefault();
      if (phase !== "submitting") cancel();
    };
    dialog.addEventListener("cancel", onCancel);
    return () => dialog.removeEventListener("cancel", onCancel);
  }, [phase, cancel]);

  const unsynced = phase === "unsynced" && lastFlush;
  return (
    <dialog ref={ref} className="dialog submit-dialog" aria-labelledby={titleId}>
      <h3 id={titleId}>{unsynced ? t("delivery.submit.unsyncedTitle") : t("delivery.submit.title")}</h3>
      <div className="dialog-body">
        {(phase === "confirm" || phase === "saving") && (
          <>
            <p>{t("delivery.submit.text")}</p>
            {unanswered > 0 && <p className="submit-fact warn">{t("delivery.submit.unanswered", { count: unanswered })}</p>}
            {flagged > 0 && <p className="submit-fact warn">{t("student.runner.submitFlagged", { count: flagged })}</p>}
            {pending > 0 && <p>{t("delivery.submit.pending", { count: pending })}</p>}
          </>
        )}
        {phase === "saving" && (
          <p role="status" className="submit-progress">
            {t("delivery.submit.saving")}
          </p>
        )}
        {phase === "submitting" && <p role="status">{t("delivery.submit.submitting")}</p>}
        {unsynced && (
          <div role="alert">
            {lastFlush.network && <p>{t("delivery.submit.offline")}</p>}
            {lastFlush.pending > 0 && <p>{t("delivery.submit.notConfirmed", { count: lastFlush.pending })}</p>}
            {lastFlush.conflicts > 0 && <p>{t("delivery.submit.conflicts", { count: lastFlush.conflicts })}</p>}
            {lastFlush.rejected > 0 && <p>{t("delivery.submit.rejected", { count: lastFlush.rejected })}</p>}
            <p>{t("delivery.submit.unsyncedText")}</p>
          </div>
        )}
        {phase === "failed" && (
          <p role="alert" className="form-error">
            {t("delivery.submit.failed", { message: describeError(error, t) })}
          </p>
        )}
      </div>
      <div className="dialog-actions">
        <button ref={backRef} type="button" className="secondary" onClick={cancel} disabled={phase === "submitting"}>
          {phase === "saving" ? t("delivery.submit.cancelSaving") : t("delivery.submit.back")}
        </button>
        {unsynced ? (
          <>
            <button type="button" className="secondary" onClick={confirm}>
              {t("delivery.submit.retrySave")}
            </button>
            <button type="button" className="danger" onClick={submitAnyway}>
              {t("delivery.submit.submitAnyway")}
            </button>
          </>
        ) : (
          <button type="button" className="btn btn-primary" onClick={confirm} disabled={busy}>
            {busy ? t("delivery.submit.working") : phase === "failed" ? t("delivery.submit.retry") : t("delivery.submit.confirm")}
          </button>
        )}
      </div>
    </dialog>
  );
}
