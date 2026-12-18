import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { auth } from "../../api";
import { describeError } from "../../lib/errors";
import { PASSWORD_MIN_LENGTH } from "../../lib/types/accounts";
import { Alert } from "../Alert";
import { useMountedRef } from "./useMountedRef";

interface PasswordChangeFormProps {
  /** Forced change of a temporary password (first sign-in / admin reset): the temporary password was just entered, so it is not asked again. */
  forced?: boolean;
  relaxed?: boolean;
  onChanged: () => void;
}

/** Own password change; on success the API layer already holds the new tokens. */
export function PasswordChangeForm({ forced = false, relaxed = false, onChanged }: PasswordChangeFormProps) {
  const { t } = useTranslation();
  const minimum = relaxed ? 1 : PASSWORD_MIN_LENGTH;
  const ids = { current: useId(), next: useId(), confirm: useId(), hint: useId(), show: useId() };
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [localError, setLocalError] = useState("");
  const [done, setDone] = useState(false);
  const mounted = useMountedRef();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setDone(false);
    if (next.length < minimum) {
      setLocalError(relaxed ? t("account.password.devHint") : t("account.password.tooShort", { min: minimum }));
      return;
    }
    if (next !== confirm) {
      setLocalError(t("account.password.mismatch"));
      return;
    }
    setLocalError("");
    setBusy(true);
    try {
      await auth.changePassword(forced ? null : current, next);
      if (!mounted.current) return;
      setCurrent("");
      setNext("");
      setConfirm("");
      setDone(true);
      setBusy(false);
      onChanged();
    } catch (cause) {
      if (!mounted.current) return;
      setError(cause);
      setBusy(false);
    }
  };

  const type = visible ? "text" : "password";
  return (
    <form className="account-form" onSubmit={(event) => void submit(event)} noValidate>
      {!forced && (
        <div className="field">
          <label htmlFor={ids.current}>{t("account.password.current")}</label>
          <input
            id={ids.current}
            type={type}
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
            autoComplete="current-password"
            required
          />
        </div>
      )}
      <div className="field">
        <label htmlFor={ids.next}>{t("account.password.new")}</label>
        <input
          id={ids.next}
          type={type}
          value={next}
          onChange={(event) => setNext(event.target.value)}
          autoComplete="new-password"
          minLength={minimum}
          maxLength={128}
          aria-describedby={ids.hint}
          required
        />
        <small id={ids.hint}>{relaxed ? t("account.password.devHint") : t("account.password.hint", { min: minimum })}</small>
      </div>
      <div className="field">
        <label htmlFor={ids.confirm}>{t("account.password.confirm")}</label>
        <input
          id={ids.confirm}
          type={type}
          value={confirm}
          onChange={(event) => setConfirm(event.target.value)}
          autoComplete="new-password"
          required
        />
      </div>
      <label className="inline-check" htmlFor={ids.show}>
        <input id={ids.show} type="checkbox" checked={visible} onChange={(event) => setVisible(event.target.checked)} />
        {t("account.password.show")}
      </label>
      {localError && <Alert tone="error">{localError}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {done && !forced && <Alert tone="success">{t("account.password.changed")}</Alert>}
      <button type="submit" className="btn btn-primary" disabled={busy}>
        {busy ? t("account.password.submitting") : t("account.password.submit")}
      </button>
    </form>
  );
}
