import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { API_BASE, api, apiFetch, toApiError } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import type { FaceReferenceStatus } from "../../lib/types/accounts";
import { IDENTITY_CHECK_MAX_BYTES } from "../../lib/types/delivery";
import { requestSignal } from "../../proctoring/net";
import { Alert } from "../Alert";
import { FaceCapture, type FaceSnapshot } from "../exam/FaceCapture";

/**
 * Reference face photo at first sign-in (ТЗ §12). Before every exam the server compares a new
 * photo with this one. The student gives explicit consent to biometric processing first.
 */
export function FaceEnrollment({ onEnrolled }: { onEnrolled: () => void }) {
  const { t } = useTranslation();
  const consentId = useId();
  const [consent, setConsent] = useState(false);
  const status = useAsyncData(
    (signal) => api<FaceReferenceStatus>("/account/face-reference", { signal: timeoutSignal(undefined, signal) }),
    [],
  );

  const submit = async (snapshot: FaceSnapshot): Promise<boolean> => {
    const response = await apiFetch(`${API_BASE}/account/face-reference`, {
      method: "PUT",
      headers: {
        "Content-Type": "image/jpeg",
        "X-Content-Sha256": snapshot.digest,
        "X-Identity-Details": snapshot.details,
        "X-Face-Consent": status.data?.consent_version ?? "",
      },
      body: snapshot.blob,
      signal: requestSignal(60_000),
    });
    if (!response.ok) throw await toApiError(response);
    onEnrolled();
    return true;
  };

  if (status.error !== null) return <Alert tone="error">{describeError(status.error, t)}</Alert>;
  if (!status.data) {
    return (
      <p className="muted" role="status">
        {t("common.loading")}
      </p>
    );
  }
  return (
    <FaceCapture
      headingId={`${consentId}-title`}
      title={t("auth.setup.faceCaptureTitle")}
      intro={t("auth.setup.faceCaptureIntro")}
      maxBytes={IDENTITY_CHECK_MAX_BYTES}
      onSubmit={submit}
      sendBlocked={!consent}
      purpose="reference"
    >
      <label className="choice consent-choice" htmlFor={consentId}>
        <input id={consentId} type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
        <span>{t("auth.setup.faceConsent", { version: status.data.consent_version })}</span>
      </label>
    </FaceCapture>
  );
}
