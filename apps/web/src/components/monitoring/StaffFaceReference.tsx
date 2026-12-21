import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { loadStaffReference, registerStaffReference } from "../../lib/staffReference";
import { IDENTITY_CHECK_MAX_BYTES } from "../../lib/types/delivery";
import { Alert } from "../Alert";
import { FaceCapture, type FaceSnapshot } from "../exam/FaceCapture";
import { Modal } from "../Modal";
import { awaitingFaceReference, type MonitorSession } from "./proctoringMode";

/**
 * HYBRID_IDENTITY (ADR-013, HYB-03): преподаватель экзамена или администратор один раз очно
 * регистрирует лицо студента, если подтверждённого эталона в базе ещё нет. К экзамену это не
 * допускает: допуск даёт сверка 1:1 или подтверждение сотрудником.
 */
export function StaffFaceReference({ sessions }: { sessions: readonly MonitorSession[] }) {
  const { t } = useTranslation();
  const titleId = useId();
  const [selected, setSelected] = useState<MonitorSession | null>(null);
  const waiting = awaitingFaceReference(sessions);
  if (waiting.length === 0 && !selected) return null;
  return (
    <section className="content-card in-person-identity" aria-labelledby={titleId}>
      <h3 id={titleId}>{t("localIdentity.reference.title")}</h3>
      <p className="muted small-text">{t("localIdentity.reference.intro")}</p>
      <ul className="in-person-list">
        {waiting.map((session) => (
          <li key={session.id}>
            <b>{session.student_name}</b>
            <button type="button" className="btn btn-outline-primary btn-sm" onClick={() => setSelected(session)}>
              {t("localIdentity.reference.open")}
              <span className="sr-only"> {session.student_name}</span>
            </button>
          </li>
        ))}
      </ul>
      {selected && <ReferenceDialog session={selected} onClose={() => setSelected(null)} />}
    </section>
  );
}

function ReferenceDialog({ session, onClose }: { session: MonitorSession; onClose: () => void }) {
  const { t } = useTranslation();
  const id = useId();
  const [documentChecked, setDocumentChecked] = useState(false);
  const [consent, setConsent] = useState(false);
  const [registered, setRegistered] = useState(false);
  const status = useAsyncData((signal) => loadStaffReference(session.id, signal), [session.id]);

  const submit = async (snapshot: FaceSnapshot): Promise<boolean> => {
    await registerStaffReference(session.id, snapshot, status.data?.consent_version ?? "");
    setRegistered(true);
    return true;
  };

  return (
    <Modal open onClose={onClose} title={t("localIdentity.reference.dialogTitle", { name: session.student_name })}>
      {status.error !== null && <Alert tone="error">{describeError(status.error, t)}</Alert>}
      {status.error === null && !status.data && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {registered && <Alert tone="success">{t("localIdentity.reference.done")}</Alert>}
      {!registered && status.data?.approved && <Alert tone="info">{t("localIdentity.reference.exists")}</Alert>}
      {!registered && status.data && !status.data.approved && (
        <FaceCapture
          headingId={`${id}-title`}
          title={t("localIdentity.reference.captureTitle")}
          intro={t("localIdentity.reference.captureIntro")}
          maxBytes={IDENTITY_CHECK_MAX_BYTES}
          onSubmit={submit}
          sendBlocked={!documentChecked || !consent}
          purpose="reference"
        >
          <label className="choice consent-choice" htmlFor={`${id}-document`}>
            <input id={`${id}-document`} type="checkbox" checked={documentChecked} onChange={(event) => setDocumentChecked(event.target.checked)} />
            <span>{t("localIdentity.staff.documentChecked")}</span>
          </label>
          <label className="choice consent-choice" htmlFor={`${id}-consent`}>
            <input id={`${id}-consent`} type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
            <span>{t("localIdentity.reference.consent", { version: status.data.consent_version })}</span>
          </label>
        </FaceCapture>
      )}
    </Modal>
  );
}
