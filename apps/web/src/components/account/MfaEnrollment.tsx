import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import type { MfaSetup, RecoveryCodes } from "../../lib/types/accounts";
import { Alert } from "../Alert";
import { formatSecret } from "./format";
import { useMountedRef } from "./useMountedRef";

interface MfaEnrollmentProps {
  onEnabled: (recoveryCodes: string[]) => void;
  onCancel?: () => void;
}

/** TOTP enrollment: QR code (data: SVG), manual key, confirmation code → recovery codes. */
export function MfaEnrollment({ onEnabled, onCancel }: MfaEnrollmentProps) {
  const { t } = useTranslation();
  const ids = { code: useId(), secret: useId() };
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [copied, setCopied] = useState(false);
  const mounted = useMountedRef();

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const created = await api<MfaSetup>("/account/mfa/setup", { method: "POST", signal: timeoutSignal() });
      if (mounted.current) setSetup(created);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const confirm = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await api<RecoveryCodes>("/account/mfa/enable", {
        method: "POST",
        body: JSON.stringify({ code: code.replace(/\s+/g, "") }),
        signal: timeoutSignal(),
      });
      if (!mounted.current) return;
      setBusy(false);
      onEnabled(result.recovery_codes);
    } catch (cause) {
      if (!mounted.current) return;
      setError(cause);
      setBusy(false);
    }
  };

  const copySecret = async () => {
    if (!setup) return;
    try {
      await navigator.clipboard.writeText(setup.secret);
      if (mounted.current) setCopied(true);
    } catch {
      /* clipboard unavailable (http): the key stays visible for manual copy */
    }
  };

  if (!setup) {
    return (
      <div className="mfa-enrollment">
        <p>{t("account.mfa.explain")}</p>
        <ol className="steps">
          <li>{t("account.mfa.step1")}</li>
          <li>{t("account.mfa.step2")}</li>
          <li>{t("account.mfa.step3")}</li>
        </ol>
        {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
        <div className="button-row">
          <button type="button" className="btn btn-primary" onClick={() => void start()} disabled={busy}>
            {busy ? t("common.loading") : t("account.mfa.start")}
          </button>
          {onCancel && (
            <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
              {t("account.mfa.cancel")}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="mfa-enrollment">
      <p>{t("account.mfa.step2")}</p>
      <img
        className="mfa-qr"
        src={`data:image/svg+xml;utf8,${encodeURIComponent(setup.qr_svg)}`}
        alt={t("account.mfa.qrAlt")}
        width={225}
        height={225}
      />
      <p id={ids.secret}>{t("account.mfa.manual")}</p>
      <div className="secret-row">
        <code aria-describedby={ids.secret}>{formatSecret(setup.secret)}</code>
        <button type="button" className="secondary small" onClick={() => void copySecret()}>
          {copied ? t("account.mfa.copied") : t("account.mfa.copy")}
        </button>
      </div>
      <form className="account-form" onSubmit={(event) => void confirm(event)}>
        <div className="field">
          <label htmlFor={ids.code}>{t("account.mfa.step3")}</label>
          <input
            id={ids.code}
            className="otp-input"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9 ]{6,7}"
            maxLength={7}
            required
          />
        </div>
        {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
        <div className="button-row">
          <button type="submit" className="btn btn-primary" disabled={busy || code.replace(/\s+/g, "").length !== 6}>
            {busy ? t("account.mfa.enabling") : t("account.mfa.enable")}
          </button>
          {onCancel && (
            <button type="button" className="secondary" onClick={onCancel} disabled={busy}>
              {t("account.mfa.cancel")}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
