import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { describeError } from "../../lib/errors";
import { Alert } from "../Alert";
import { createManualIncident } from "./monitoringApi";

const SEVERITIES = ["low", "medium", "high"] as const;

/** Ручной инцидент проктора (ТЗ §9): событие PROCTOR_MANUAL и инцидент на review. */
export function ManualIncidentForm({ sessionId, onCreated }: { sessionId: string; onCreated: () => void }) {
  const { t } = useTranslation();
  const [title, setTitle] = useState("");
  const [severity, setSeverity] = useState<(typeof SEVERITIES)[number]>("medium");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [created, setCreated] = useState(false);
  const titleId = useId();
  const severityId = useId();
  const noteId = useId();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setCreated(false);
    try {
      await createManualIncident(sessionId, title.trim(), severity, note.trim());
      setTitle("");
      setNote("");
      setCreated(true);
      onCreated();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="inline-form" data-live-section="manual" onSubmit={(event) => void submit(event)}>
      <h4>{t("monitoring.control.manualTitle")}</h4>
      <div className="field">
        <label htmlFor={titleId}>{t("monitoring.control.manualName")}</label>
        <input id={titleId} data-live-focus="manual" value={title} onChange={(event) => setTitle(event.target.value)} minLength={3} maxLength={255} required />
      </div>
      <div className="field">
        <label htmlFor={severityId}>{t("monitoring.control.manualSeverity")}</label>
        <select id={severityId} value={severity} onChange={(event) => setSeverity(event.target.value as (typeof SEVERITIES)[number])}>
          {SEVERITIES.map((option) => (
            <option key={option} value={option}>
              {t(`severity.${option}`)}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={noteId}>{t("monitoring.control.manualNote")}</label>
        <textarea id={noteId} value={note} onChange={(event) => setNote(event.target.value)} rows={2} maxLength={2000} />
      </div>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {created && <Alert tone="success">{t("monitoring.control.manualCreated")}</Alert>}
      <button type="submit" className="secondary" disabled={busy || title.trim().length < 3}>
        {busy ? t("common.loading") : t("monitoring.control.manualCreate")}
      </button>
    </form>
  );
}
