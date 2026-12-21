import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { confirmDeviceCode, confirmInPerson } from "../../lib/deviceEnrollment";
import { describeError } from "../../lib/errors";
import { formatDate } from "../../lib/format";
import { Alert } from "../Alert";
import { Modal } from "../Modal";
import { awaitingLocalIdentity, type MonitorSession } from "./proctoringMode";

interface InPersonIdentityProps {
  /** Попытки экзамена: показываются ожидающие проверки личности в LOCAL_ONLY и HYBRID_IDENTITY. */
  sessions: readonly MonitorSession[];
  /** Личность подтверждена: список участников нужно обновить. */
  onChanged: () => void;
}

/**
 * Очная идентификация для LOCAL_ONLY (план, P0-04) и HYBRID_IDENTITY (ADR-013): сотрудник в
 * аудитории подтверждает регистрацию устройства кодом студента (только LOCAL_ONLY) либо личность
 * по документу. Фото и видео студента сотруднику не передаются — проверка проходит лично.
 */
export function InPersonIdentity({ sessions, onChanged }: InPersonIdentityProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const [selected, setSelected] = useState<MonitorSession | null>(null);
  const waiting = awaitingLocalIdentity(sessions);
  if (waiting.length === 0 && !selected) return null;
  return (
    <section className="content-card in-person-identity" aria-labelledby={titleId}>
      <h3 id={titleId}>{t("localIdentity.staff.title", { count: waiting.length })}</h3>
      <p className="muted small-text">{t("localIdentity.staff.intro")}</p>
      <ul className="in-person-list">
        {waiting.map((session) => (
          <li key={session.id}>
            <b>{session.student_name}</b>
            <button type="button" className="btn btn-outline-primary btn-sm" data-session-id={session.id} onClick={() => setSelected(session)}>
              {t("localIdentity.staff.open")}
              <span className="sr-only"> {session.student_name}</span>
            </button>
          </li>
        ))}
      </ul>
      {selected && (
        <InPersonDialog
          session={selected}
          onClose={() => setSelected(null)}
          onConfirmed={() => {
            setSelected(null);
            onChanged();
          }}
        />
      )}
    </section>
  );
}

interface InPersonDialogProps {
  session: MonitorSession;
  onClose: () => void;
  onConfirmed: () => void;
}

function InPersonDialog({ session, onClose, onConfirmed }: InPersonDialogProps) {
  const { t, i18n } = useTranslation();
  const codeId = useId();
  const documentId = useId();
  const [code, setCode] = useState("");
  const [documentChecked, setDocumentChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [deviceUntil, setDeviceUntil] = useState<string | null>(null);

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const confirmCode = () =>
    run(async () => {
      const row = await confirmDeviceCode(session.student_id, code);
      setCode("");
      setDeviceUntil(row.expires_at ? formatDate(row.expires_at, i18n.language) : t("common.empty"));
    });

  const confirmPerson = () =>
    run(async () => {
      await confirmInPerson(session.id, session.processing_profile);
      onConfirmed();
    });

  return (
    <Modal open onClose={onClose} title={t("localIdentity.staff.dialogTitle", { name: session.student_name })}>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {session.processing_profile === "LOCAL_ONLY" && (
      <form
        className="in-person-block"
        onSubmit={(event) => {
          event.preventDefault();
          void confirmCode();
        }}
      >
        <h4>{t("localIdentity.staff.deviceTitle")}</h4>
        <p className="muted small-text">{t("localIdentity.staff.deviceHint")}</p>
        <label htmlFor={codeId}>{t("localIdentity.staff.codeLabel")}</label>
        <div className="in-person-row">
          <input
            id={codeId}
            className="mono"
            inputMode="numeric"
            autoComplete="off"
            pattern="[0-9]{6}"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
          />
          <button type="submit" className="btn btn-primary" disabled={busy || code.length !== 6}>
            {t("localIdentity.staff.confirmCode")}
          </button>
        </div>
        {deviceUntil && <Alert tone="success">{t("localIdentity.staff.deviceConfirmed", { date: deviceUntil })}</Alert>}
      </form>
      )}
      <div className="in-person-block">
        <h4>{t("localIdentity.staff.personTitle")}</h4>
        <p className="muted small-text">
          {t(session.processing_profile === "HYBRID_IDENTITY" ? "localIdentity.staff.personHintHybrid" : "localIdentity.staff.personHint")}
        </p>
        <label className="choice consent-choice" htmlFor={documentId}>
          <input id={documentId} type="checkbox" checked={documentChecked} onChange={(event) => setDocumentChecked(event.target.checked)} />
          <span>{t("localIdentity.staff.documentChecked")}</span>
        </label>
        <button type="button" className="btn btn-primary" onClick={() => void confirmPerson()} disabled={busy || !documentChecked}>
          {t("localIdentity.staff.confirmPerson")}
        </button>
      </div>
    </Modal>
  );
}
