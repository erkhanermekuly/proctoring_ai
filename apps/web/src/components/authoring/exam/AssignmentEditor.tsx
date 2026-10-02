import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { accommodationDraft, accommodationsPayload, extraMinutes } from "../../../lib/exams/accommodations";
import { sendJson } from "../../../lib/exams/http";
import { describeError } from "../../../lib/errors";
import type { AssignmentRow } from "../../../lib/types/exams";
import { Alert } from "../../Alert";
import { useMounted } from "../useMounted";
import { AccommodationsFields } from "./AccommodationsFields";

interface AssignmentEditorProps {
  examId: string;
  row: AssignmentRow;
  onSaved: () => void;
  onCancel: () => void;
}

/** Extra time and accommodations of one assignment (until the student starts an attempt). */
export function AssignmentEditor({ examId, row, onSaved, onCancel }: AssignmentEditorProps) {
  const { t } = useTranslation();
  const mounted = useMounted();
  const [value, setValue] = useState(() => accommodationDraft(row.extra_time_minutes, row.accommodations));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const minutes = extraMinutes(value);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (minutes === null) return;
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/exams/${examId}/assignments/${row.id}`, "PATCH", {
        extra_time_minutes: minutes,
        accommodations: accommodationsPayload(value),
      });
      if (mounted.current) onSaved();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <form className="assignment-editor" onSubmit={(event) => void submit(event)} aria-label={t("authoring.assignments.editFor", { name: row.student_name })}>
      <h4>{t("authoring.assignments.editFor", { name: row.student_name })}</h4>
      <AccommodationsFields value={value} onChange={setValue} />
      {minutes === null && <Alert tone="warning">{t("authoring.accommodations.extraTimeInvalid")}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="button-row">
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy || minutes === null}>
          {busy ? t("common.loading") : t("common.save")}
        </button>
        <button type="button" className="secondary small" onClick={onCancel} disabled={busy}>
          {t("common.cancel")}
        </button>
      </div>
    </form>
  );
}
