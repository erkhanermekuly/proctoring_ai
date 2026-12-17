import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeAnswer } from "../../lib/answers";
import { describeError } from "../../lib/errors";
import type { AnswerConflict } from "../../lib/examCore";
import { timeoutSignal } from "../../lib/time";
import type { SessionDetail } from "../../lib/types";
import type { DeliveryQuestion } from "../../lib/types/delivery";

interface ConflictDialogProps {
  sessionId: string;
  conflict: AnswerConflict | null;
  question: DeliveryQuestion | null;
  localValue: unknown;
  onResolve: (conflict: AnswerConflict, choice: "server" | "mine") => Promise<void>;
}

/**
 * Explicit resolution of ANSWER_VERSION_CONFLICT. The safe default is keeping the
 * student's own answer: focus is moved to it after `showModal()` (React `autoFocus` does not
 * work inside `<dialog>`), so Enter never discards the student's work.
 */
export function ConflictDialog({ sessionId, conflict, question, localValue, onResolve }: ConflictDialogProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const open = Boolean(conflict && question);

  const server = useAsyncData(
    async (signal) => {
      const detail = await api<SessionDetail>(`/sessions/${sessionId}`, { signal: timeoutSignal(undefined, signal) });
      return detail.answers.find((answer) => answer.question_id === conflict?.questionId) ?? null;
    },
    [sessionId, conflict?.questionId, conflict?.serverVersion],
    open,
  );

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
      keepRef.current?.focus();
    } else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const prevent = (event: Event) => event.preventDefault(); // a conflict must be resolved explicitly
    dialog.addEventListener("cancel", prevent);
    return () => dialog.removeEventListener("cancel", prevent);
  }, []);

  const resolve = async (choice: "server" | "mine") => {
    if (!conflict) return;
    setBusy(true);
    setError(null);
    try {
      await onResolve(conflict, choice);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog ref={ref} className="dialog conflict-dialog" aria-labelledby={titleId}>
      <h3 id={titleId}>{t("exam.runner.conflictTitle")}</h3>
      <div className="dialog-body">
        <p>{t("exam.runner.conflictText")}</p>
        {question && (
          <dl className="conflict-versions">
            <dt>{t("exam.runner.conflictMine")}</dt>
            <dd>{describeAnswer(question, localValue, t)}</dd>
            <dt>{t("exam.runner.conflictServer")}</dt>
            <dd>{server.loading ? t("common.loading") : describeAnswer(question, server.data?.value, t)}</dd>
          </dl>
        )}
        {error !== null && (
          <p role="alert" className="form-error">
            {describeError(error, t)}
          </p>
        )}
      </div>
      <div className="dialog-actions">
        <button type="button" className="secondary" onClick={() => void resolve("server")} disabled={busy}>
          {t("exam.runner.acceptServer")}
        </button>
        <button ref={keepRef} type="button" className="btn btn-primary" onClick={() => void resolve("mine")} disabled={busy}>
          {t("exam.runner.keepMine")}
        </button>
      </div>
    </dialog>
  );
}
