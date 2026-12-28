import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import type { StudentExam } from "../../lib/types/delivery";
import { Alert } from "../Alert";
import { Icon, type IconName } from "../Icon";

const POINTS: Array<{ key: string; icon: IconName }> = [
  { key: "point1", icon: "eye" },
  { key: "point2", icon: "camera" },
  { key: "point3", icon: "user" },
  { key: "point4", icon: "wifi" },
];

interface ConsentStepProps {
  sessionId: string;
  exam: StudentExam;
  /** Профиль попытки допускает живой просмотр: в LOCAL_ONLY и HYBRID_IDENTITY видео не передаётся. */
  liveView: boolean;
  onDone: () => void;
}

export function ConsentStep({ sessionId, exam, liveView, onDone }: ConsentStepProps) {
  const { t } = useTranslation();
  const watched = liveView && (exam.requires_camera || exam.requires_screen_share);
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accepted) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/sessions/${sessionId}/consent`, {
        method: "POST",
        body: JSON.stringify({ accepted: true, policy_version: exam.consent_version }),
        signal: timeoutSignal(),
      });
      onDone();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="student-card step-card" aria-labelledby="consent-title">
      <div className="student-card-head">
        <div>
          <h2 id="consent-title">{t("exam.consent.title")}</h2>
          <p>{t("exam.consent.intro")}</p>
        </div>
      </div>
      <ul className="consent-points student-points">
        {POINTS.map((point) => (
          <li key={point.key}>
            <span className="student-point-icon" aria-hidden="true">
              <Icon name={point.icon} size={18} />
            </span>
            <span>{t(`exam.consent.${point.key}`)}</span>
          </li>
        ))}
        {watched && (
          <li>
            <span className="student-point-icon" aria-hidden="true">
              <Icon name="screen" size={18} />
            </span>
            <span>{t("exam.consent.live")}</span>
          </li>
        )}
      </ul>
      <form onSubmit={(event) => void submit(event)} className="consent-form">
        <label className="choice">
          <input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} required />
          <span>{t("exam.consent.checkbox")}</span>
        </label>
        {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
        <div className="student-card-footer">
          <p className="muted small-text">{t("exam.consent.version", { version: exam.consent_version })}</p>
          <button type="submit" className="btn btn-primary btn-lg" disabled={!accepted || busy}>
            {busy ? t("exam.consent.accepting") : t("exam.consent.accept")}
            <Icon name="chevronRight" size={18} />
          </button>
        </div>
      </form>
    </section>
  );
}
