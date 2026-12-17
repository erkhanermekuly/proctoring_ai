import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { describeError } from "../../lib/errors";
import type { Incident } from "../../lib/types";
import { requestSignal } from "../../proctoring/net";
import { Alert } from "../Alert";

const TARGETS = ["TEACHER", "COMMITTEE"] as const;

/** Эскалация преподавателю или комиссии (ТЗ §9): решение по-прежнему за человеком. */
export function EscalateForm({ incident, onDone }: { incident: Incident; onDone: () => void }) {
  const { t } = useTranslation();
  const [to, setTo] = useState<(typeof TARGETS)[number]>("COMMITTEE");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);
  const noteId = useId();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/incidents/${incident.id}/escalate`, {
        method: "POST",
        body: JSON.stringify({ to, note: note.trim() }),
        signal: requestSignal(),
      });
      setDone(true);
      setNote("");
      onDone();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="inline-form" onSubmit={(event) => void submit(event)}>
      <fieldset>
        <legend>{t("monitoring.control.escalateTitle")}</legend>
        {TARGETS.map((option) => (
          <label key={option} className="choice">
            <input type="radio" name={`escalate-${incident.id}`} value={option} checked={to === option} onChange={() => setTo(option)} />
            <span>{t(`monitoring.control.escalateTarget.${option}`)}</span>
          </label>
        ))}
      </fieldset>
      <div className="field">
        <label htmlFor={noteId}>{t("monitoring.control.escalateNote")}</label>
        <textarea id={noteId} value={note} onChange={(event) => setNote(event.target.value)} rows={2} minLength={3} maxLength={2000} required />
      </div>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {done && <Alert tone="success">{t("monitoring.control.escalated")}</Alert>}
      <button type="submit" className="secondary" disabled={busy || note.trim().length < 3}>
        {busy ? t("common.loading") : t("monitoring.control.escalate")}
      </button>
    </form>
  );
}
