import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, auth, type User } from "../../api";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import { Alert } from "../Alert";
import { FaceEnrollment } from "./FaceEnrollment";
import { MfaEnrollment } from "./MfaEnrollment";
import { PasswordChangeForm } from "./PasswordChangeForm";
import { RecoveryCodesPanel } from "./RecoveryCodesPanel";
import { useMountedRef } from "./useMountedRef";

interface AccountSetupFlowProps {
  user: User;
  onComplete: (user: User) => void;
  onSignOut: () => void;
}

/**
 * Mandatory account setup before anything else: a temporary password is replaced first,
 * then (for roles that require it) two-factor authentication is enrolled and the reference
 * face photo is taken (students: it is compared with the photo before every exam).
 */
export function AccountSetupFlow({ user, onComplete, onSignOut }: AccountSetupFlowProps) {
  const { t } = useTranslation();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [step, setStep] = useState(auth.pendingSetup());
  const mounted = useMountedRef();

  const proceed = useCallback(async () => {
    setError(null);
    try {
      const me = await api<User>("/auth/me", { signal: timeoutSignal() });
      if (!mounted.current) return;
      const pending = auth.pendingSetup();
      if (pending) setStep(pending);
      else onComplete(me);
    } catch (cause) {
      if (mounted.current) setError(cause);
    }
  }, [mounted, onComplete]);

  // Nothing left to set up (finished in another tab): continue into the app.
  useEffect(() => {
    if (step === null && !codes) void proceed();
  }, [codes, proceed, step]);

  if (codes) {
    return (
      <RecoveryCodesPanel
        codes={codes}
        email={user.email}
        onDone={() => {
          setCodes(null);
          void proceed();
        }}
      />
    );
  }

  return (
    <div className={step === "FACE_ENROLLMENT_REQUIRED" ? "account-setup face-setup" : "account-setup"}>
      {step === null ? (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      ) : step === "PASSWORD_CHANGE_REQUIRED" ? (
        <>
          <h2>{t("auth.setup.passwordTitle")}</h2>
          <p className="muted">{t("auth.setup.passwordIntro")}</p>
          <PasswordChangeForm forced relaxed={user.relaxed_dev_password} onChanged={() => void proceed()} />
        </>
      ) : step === "FACE_ENROLLMENT_REQUIRED" ? (
        <>
          <h2>{t("auth.setup.faceTitle")}</h2>
          <p className="muted">{t("auth.setup.faceIntro")}</p>
          <FaceEnrollment
            onEnrolled={() => {
              auth.setPendingSetup(null);
              void proceed();
            }}
          />
        </>
      ) : (
        <>
          <h2>{t("auth.setup.mfaTitle")}</h2>
          <p className="muted">{t("auth.setup.mfaIntro")}</p>
          <MfaEnrollment
            onEnabled={(recoveryCodes) => {
              auth.setPendingSetup(null);
              setCodes(recoveryCodes);
            }}
          />
        </>
      )}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <button type="button" className="link" onClick={onSignOut}>
        {t("auth.setup.signOut")}
      </button>
    </div>
  );
}
