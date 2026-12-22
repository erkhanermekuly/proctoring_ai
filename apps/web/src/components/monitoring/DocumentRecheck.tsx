import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { recheckDocument } from "../../lib/deviceEnrollment";
import { describeError } from "../../lib/errors";
import { Alert } from "../Alert";
import { Modal } from "../Modal";
import { awaitingDocumentRecheck, type MonitorSession } from "./proctoringMode";

interface DocumentRecheckProps {
  sessions: readonly MonitorSession[];
  /** Отметка сохранена: список участников нужно обновить. */
  onChanged: () => void;
}

/**
 * HYBRID_IDENTITY во время экзамена: сверка лица на устройстве прервалась (обычно студент
 * перезагрузил страницу), и сотрудник лично сверяет документ. Это не нарушение; медиа не
 * запрашивается. Другого человека фиксируют ручным инцидентом, а не этой отметкой.
 */
export function DocumentRecheck({ sessions, onChanged }: DocumentRecheckProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const checkId = useId();
  const [selected, setSelected] = useState<MonitorSession | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const waiting = awaitingDocumentRecheck(sessions);
  if (waiting.length === 0 && !selected) return null;

  const open = (session: MonitorSession) => {
    setChecked(false);
    setError(null);
    setSelected(session);
  };
  const confirm = async (session: MonitorSession) => {
    setBusy(true);
    setError(null);
    try {
      await recheckDocument(session.id);
      setSelected(null);
      onChanged();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="content-card in-person-identity" aria-labelledby={titleId}>
      <h3 id={titleId}>{t("localIdentity.recheck.title", { count: waiting.length })}</h3>
      <p className="muted small-text">{t("localIdentity.recheck.intro")}</p>
      <ul className="in-person-list">
        {waiting.map((session) => (
          <li key={session.id}>
            <b>{session.student_name}</b>
            <button type="button" className="btn btn-outline-primary btn-sm" data-session-id={session.id} onClick={() => open(session)}>
              {t("localIdentity.recheck.open")}
              <span className="sr-only"> {session.student_name}</span>
            </button>
          </li>
        ))}
      </ul>
      {selected && (
        <Modal open onClose={() => setSelected(null)} title={t("localIdentity.recheck.dialogTitle", { name: selected.student_name })}>
          {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
          <div className="in-person-block">
            <p className="muted small-text">{t("localIdentity.recheck.hint")}</p>
            <label className="choice consent-choice" htmlFor={checkId}>
              <input id={checkId} type="checkbox" checked={checked} onChange={(event) => setChecked(event.target.checked)} />
              <span>{t("localIdentity.staff.documentChecked")}</span>
            </label>
            <button type="button" className="btn btn-primary" onClick={() => void confirm(selected)} disabled={busy || !checked}>
              {t("localIdentity.recheck.confirm")}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}
