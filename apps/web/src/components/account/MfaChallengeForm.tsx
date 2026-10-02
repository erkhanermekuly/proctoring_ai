import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { Alert } from "../Alert";

interface MfaChallengeFormProps {
  busy: boolean;
  error: string;
  onSubmit: (code: string) => void;
  onBack: () => void;
}

/** Second sign-in step: authenticator code or a one-time recovery code. */
export function MfaChallengeForm({ busy, error, onSubmit, onBack }: MfaChallengeFormProps) {
  const { t } = useTranslation();
  const ids = { code: useId(), hint: useId() };
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState("");

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (code.trim()) onSubmit(code.trim());
  };

  const toggle = () => {
    setRecovery((value) => !value);
    setCode("");
  };

  return (
    <form onSubmit={submit}>
      <div className="field">
        <label htmlFor={ids.code}>{recovery ? t("auth.mfa.recoveryCode") : t("auth.mfa.code")}</label>
        {recovery ? (
          <input
            id={ids.code}
            key="recovery"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={ids.hint}
            maxLength={64}
            required
            autoFocus
          />
        ) : (
          <input
            id={ids.code}
            key="totp"
            className="otp-input"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9 ]{6,7}"
            maxLength={7}
            aria-describedby={ids.hint}
            required
            autoFocus
          />
        )}
        <small id={ids.hint}>{recovery ? t("auth.mfa.recoveryHint") : t("auth.mfa.intro")}</small>
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      <button type="submit" className="btn btn-primary full" disabled={busy}>
        {busy ? t("auth.submitting") : t("auth.mfa.submit")}
      </button>
      <div className="login-links">
        <button type="button" className="link" onClick={toggle} disabled={busy}>
          {recovery ? t("auth.mfa.useApp") : t("auth.mfa.useRecovery")}
        </button>
        <button type="button" className="link" onClick={onBack} disabled={busy}>
          {t("auth.mfa.back")}
        </button>
      </div>
    </form>
  );
}
