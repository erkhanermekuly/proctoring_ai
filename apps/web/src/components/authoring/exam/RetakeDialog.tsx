import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../../lib/errors";
import { isoToLocalInput, localInputToIso } from "../../../lib/exams/datetime";
import { sendJson } from "../../../lib/exams/http";
import { formatDateTime } from "../../../lib/format";
import { parseServerDate } from "../../../lib/time";
import type { AssignmentRow, RetakeResult, StaffExam } from "../../../lib/types/exams";
import { Alert } from "../../Alert";
import { useMounted } from "../useMounted";

interface RetakeDialogProps {
  exam: StaffExam;
  /** Студенты, которым открывается ещё одна попытка. */
  rows: AssignmentRow[];
  onDone: (result: RetakeResult) => void;
  onCancel: () => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Повторный доступ к экзамену для тех, кто его уже прошёл: новая попытка с чистыми ответами,
 * прежние остаются в истории. Обоснование (≥ 10 символов) пишется в журнал аудита. Если окно
 * экзамена закрыто, нужен личный срок доступа.
 */
export function RetakeDialog({ exam, rows, onDone, onCancel }: RetakeDialogProps) {
  const { t, i18n } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const ids = { title: useId(), reason: useId(), until: useId(), untilHelp: useId() };
  const mounted = useMounted();
  const [now] = useState(() => Date.now());
  const windowClosed = parseServerDate(exam.ends_at) <= now;
  const [reason, setReason] = useState("");
  const [until, setUntil] = useState(() => (windowClosed ? isoToLocalInput(new Date(now + DAY_MS).toISOString()) : ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    reasonRef.current?.focus();
    const handleCancel = (event: Event) => {
      event.preventDefault();
      onCancel();
    };
    dialog.addEventListener("cancel", handleCancel);
    return () => {
      dialog.removeEventListener("cancel", handleCancel);
      if (dialog.open) dialog.close();
    };
  }, [onCancel]);

  const untilIso = until ? localInputToIso(until) : null;
  const untilProblem = windowClosed && !untilIso ? "required" : untilIso && parseServerDate(untilIso) <= Date.now() ? "past" : null;
  const valid = reason.trim().length >= 10 && untilProblem === null;

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const result = await sendJson<RetakeResult>(`/exams/${exam.id}/assignments/retake`, "POST", {
        assignment_ids: rows.map((row) => row.id),
        reason: reason.trim(),
        access_until: untilIso,
      });
      if (mounted.current) onDone(result);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const shown = rows.slice(0, 5);
  return (
    <dialog ref={ref} className="dialog retake-dialog" aria-labelledby={ids.title}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h3 id={ids.title}>{t("authoring.retake.title", { count: rows.length })}</h3>
        <div className="dialog-body">
          <p>{t("authoring.retake.text")}</p>
          <ul className="retake-names">
            {shown.map((row) => (
              <li key={row.id}>
                <b>{row.student_name}</b>
                <small>{t("authoring.retake.attemptsNow", { used: row.attempts_used, max: row.attempts_allowed })}</small>
              </li>
            ))}
            {rows.length > shown.length && <li className="muted">{t("authoring.retake.more", { count: rows.length - shown.length })}</li>}
          </ul>
          <div className="field">
            <label htmlFor={ids.reason}>{t("authoring.retake.reason")}</label>
            <textarea
              ref={reasonRef}
              id={ids.reason}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              minLength={10}
              maxLength={1000}
              rows={3}
              required
              placeholder={t("authoring.retake.reasonPlaceholder")}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.until}>
              {windowClosed ? t("authoring.retake.untilRequired") : t("authoring.retake.untilOptional")}
            </label>
            <input
              id={ids.until}
              type="datetime-local"
              value={until}
              onChange={(event) => setUntil(event.target.value)}
              required={windowClosed}
              aria-describedby={ids.untilHelp}
              aria-invalid={untilProblem !== null && until !== "" ? true : undefined}
            />
            <small id={ids.untilHelp} className="muted">
              {windowClosed
                ? t("authoring.retake.windowClosed", { date: formatDateTime(exam.ends_at, i18n.language) })
                : t("authoring.retake.windowOpen", { date: formatDateTime(exam.ends_at, i18n.language) })}
            </small>
            {untilProblem === "past" && <small className="field-error">{t("authoring.retake.untilPast")}</small>}
          </div>
          {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
        </div>
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
            {t("common.cancel")}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || !valid}>
            {busy ? t("common.loading") : t("authoring.retake.submit")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
