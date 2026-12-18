import { useState, useId, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { auth, ApiError } from "../../api";
import { describeError } from "../../lib/errors";
import { Alert } from "../Alert";

export function EmailChallenge({
  titleId,
  token,
  quick,
  onSuccess,
  onBack,
}: {
  titleId: string;
  token: string;
  quick: boolean;
  onSuccess: () => Promise<void>;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [email, address] = useState("");
  const [code, enter] = useState("");
  const [sent, showCode] = useState(false);
  const [busy, lock] = useState(false);
  const [expired, expire] = useState(false);
  const [error, fail] = useState("");
  const [wait, count] = useState(0);
  useEffect(() => {
    if (!wait) return;
    const timer = setTimeout(() => count(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);
  async function submit(verify: boolean) {
    if (busy || expired) return;
    lock(true);
    fail("");
    try {
      if (verify) {
        await auth.verifyMfa(token, code);
        await onSuccess();
      } else {
        await auth.sendEmailCode(token, email);
        enter("");
        showCode(true);
        count(60);
      }
    } catch (err) {
      const type = err instanceof ApiError ? err.code : "";
      if (type === "MFA_TOKEN_INVALID") {
        expire(true);
        fail(t("auth.mfa.expired"));
      } else if (type === "MFA_CODE_INVALID") fail(t("emailLogin.wrong"));
      else if (type === "EMAIL_MISMATCH") fail(t("emailLogin.mismatch"));
      else if (type === "MAIL_UNAVAILABLE") fail(t("emailLogin.unavailable"));
      else fail(describeError(err, t));
    } finally {
      lock(false);
    }
  }
  return (
    <>
      <h1 className="ds-auth__heading" id={titleId}>
        {t("emailLogin.title")}
      </h1>
      <p className="ds-auth__muted" role="status">
        {sent ? t("emailLogin.sent", { email }) : t("emailLogin.intro")}
      </p>
      {quick && <p className="ds-auth__muted">{t("emailLogin.quick")}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(sent);
        }}
      >
        <div className="field">
          <label htmlFor={id}>
            {t(sent ? "emailLogin.code" : "auth.email")}
          </label>
          {sent ? (
            <input
              key="code"
              id={id}
              className="otp-input"
              autoFocus
              autoComplete="one-time-code"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              value={code}
              onChange={(e) => enter(e.target.value.replace(/\D/g, ""))}
              required
            />
          ) : (
            <input
              key="address"
              id={id}
              type="email"
              autoFocus
              autoComplete="email"
              maxLength={254}
              value={email}
              onChange={(e) => address(e.target.value)}
              required
            />
          )}
        </div>
        {error && <Alert tone="error">{error}</Alert>}
        <button
          type="submit"
          className="btn btn-primary full"
          disabled={busy || expired}
        >
          {t(
            busy
              ? "auth.submitting"
              : sent
                ? "auth.mfa.submit"
                : "emailLogin.send",
          )}
        </button>
        <div className="login-links">
          {sent && (
            <button
              type="button"
              className="link"
              disabled={busy || expired || wait > 0}
              onClick={() => void submit(false)}
            >
              {t("emailLogin.resend")}
              {wait > 0 && " (" + wait + ")"}
            </button>
          )}
          <button
            type="button"
            className="link"
            disabled={busy}
            onClick={onBack}
          >
            {t("auth.mfa.back")}
          </button>
        </div>
      </form>
    </>
  );
}
