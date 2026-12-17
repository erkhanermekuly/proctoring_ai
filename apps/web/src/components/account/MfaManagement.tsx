import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api, auth } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatDateTime } from "../../lib/format";
import { timeoutSignal } from "../../lib/time";
import type { MfaStatus, RecoveryCodes } from "../../lib/types/accounts";
import { Alert } from "../Alert";
import { StatusBadge } from "../StatusBadge";
import { MfaEnrollment } from "./MfaEnrollment";
import { RecoveryCodesPanel } from "./RecoveryCodesPanel";
import { useMountedRef } from "./useMountedRef";

type Mode = "view" | "disable" | "regenerate";

/** Two-factor status of the own account: enable, regenerate recovery codes, disable. */
export function MfaManagement({ email }: { email: string }) {
  const { t, i18n } = useTranslation();
  const ids = { password: useId(), code: useId(), title: useId() };
  const status = useAsyncData(
    (signal) => api<MfaStatus>("/account/mfa", { signal: timeoutSignal(undefined, signal) }),
    [],
  );
  const [mode, setMode] = useState<Mode>("view");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState("");
  const mounted = useMountedRef();

  const reset = (next: Mode) => {
    setMode(next);
    setPassword("");
    setCode("");
    setError(null);
    setMessage("");
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === "disable") {
        await api("/account/mfa/disable", {
          method: "POST",
          body: JSON.stringify({ password, code: code.trim() }),
          signal: timeoutSignal(),
        });
        if (!mounted.current) return;
        reset("view");
        setMessage(t("account.mfa.disabled"));
        if (status.data?.required) auth.setPendingSetup("MFA_ENROLLMENT_REQUIRED");
      } else {
        const result = await api<RecoveryCodes>("/account/mfa/recovery-codes", {
          method: "POST",
          body: JSON.stringify({ code: code.replace(/\s+/g, "") }),
          signal: timeoutSignal(),
        });
        if (!mounted.current) return;
        reset("view");
        setCodes(result.recovery_codes);
      }
      status.reload();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const data = status.data;
  return (
    <section className="content-card" aria-labelledby={ids.title}>
      <div className="card-heading">
        <div>
          <h3 id={ids.title}>{t("account.mfa.title")}</h3>
          {data && <p>{data.required ? t("account.mfa.required") : t("account.mfa.optional")}</p>}
        </div>
        {data && (
          <StatusBadge
            kind="plain"
            value={data.enabled ? t("account.mfa.on") : t("account.mfa.off")}
            tone={data.enabled ? "success" : data.required ? "warning" : "muted"}
          />
        )}
      </div>
      {status.error !== null && <Alert tone="error">{describeError(status.error, t)}</Alert>}
      {message && <Alert tone="success">{message}</Alert>}
      {codes && (
        <RecoveryCodesPanel codes={codes} email={email} onDone={() => setCodes(null)} />
      )}
      {data && !codes && mode === "view" && (
        <>
          {data.enabled ? (
            <>
              <p>{t("account.mfa.enabledSince", { date: formatDateTime(data.enabled_at, i18n.language) })}</p>
              <p className="muted">{t("account.mfa.recoveryLeft", { count: data.recovery_codes_remaining })}</p>
              <div className="button-row">
                <button type="button" className="secondary" onClick={() => reset("regenerate")}>
                  {t("account.mfa.regenerate")}
                </button>
                <button type="button" className="secondary" onClick={() => reset("disable")}>
                  {t("account.mfa.disableTitle")}
                </button>
              </div>
            </>
          ) : (
            <MfaEnrollment
              onEnabled={(recoveryCodes) => {
                auth.setPendingSetup(null);
                setCodes(recoveryCodes);
                setMessage(t("account.mfa.enabled"));
                status.reload();
              }}
            />
          )}
        </>
      )}
      {data && !codes && (mode === "disable" || mode === "regenerate") && (
        <form className="account-form" onSubmit={(event) => void submit(event)}>
          <p>{mode === "disable" ? t("account.mfa.disableHint") : t("account.mfa.regenerateHint")}</p>
          {mode === "disable" && data.required && <Alert tone="warning">{t("account.mfa.disableWarningRequired")}</Alert>}
          {mode === "disable" && (
            <div className="field">
              <label htmlFor={ids.password}>{t("account.mfa.password")}</label>
              <input
                id={ids.password}
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                required
              />
            </div>
          )}
          <div className="field">
            <label htmlFor={ids.code}>{mode === "disable" ? t("account.mfa.codeOrRecovery") : t("account.mfa.code")}</label>
            <input
              id={ids.code}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              autoComplete="one-time-code"
              inputMode={mode === "disable" ? "text" : "numeric"}
              maxLength={64}
              required
            />
          </div>
          {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
          <div className="button-row">
            <button type="submit" className={mode === "disable" ? "danger" : "btn btn-primary"} disabled={busy}>
              {mode === "disable" ? t("account.mfa.disable") : t("account.mfa.regenerateSubmit")}
            </button>
            <button type="button" className="secondary" onClick={() => reset("view")} disabled={busy}>
              {t("account.mfa.cancel")}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
