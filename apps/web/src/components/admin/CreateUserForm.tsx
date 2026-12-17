import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api, type User } from "../../api";
import { useMountedRef } from "../account/useMountedRef";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import { PASSWORD_MIN_LENGTH, ROLE_CODES, type Group } from "../../lib/types/accounts";
import { Alert } from "../Alert";
import { Icon } from "../Icon";

interface CreateUserFormProps {
  groups: Group[];
  onCreated: (user: User) => void;
  /** Close the panel (opened from the page header «Добавить пользователя»). */
  onClose?: () => void;
}

/** New account: the panel stays open after creation so that several users can be added in a row. */
export function CreateUserForm({ groups, onCreated, onClose }: CreateUserFormProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    first.current?.focus();
  }, []);
  const ids = {
    name: useId(),
    email: useId(),
    role: useId(),
    group: useId(),
    password: useId(),
    hint: useId(),
    mustChange: useId(),
  };
  const [message, setMessage] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useMountedRef();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError(null);
    setMessage("");
    const group = String(data.get("group") ?? "");
    try {
      const user = await api<User>("/admin/users", {
        method: "POST",
        body: JSON.stringify({
          full_name: data.get("name"),
          email: data.get("email"),
          password: data.get("password"),
          role_codes: [data.get("role")],
          group_ids: group ? [group] : [],
          must_change_password: data.get("mustChange") === "on",
        }),
        signal: timeoutSignal(),
      });
      if (!mounted.current) return;
      setMessage(t("users.created", { name: user.full_name }));
      form.reset();
      onCreated(user);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="ap-card ap-create-user" aria-labelledby={titleId}>
      <div className="ap-card-head">
        <h2 className="ap-card-title" id={titleId}>
          <Icon name="plus" size={18} /> {t("users.create")}
        </h2>
        {onClose && (
          <button type="button" className="icon-button" onClick={onClose} aria-label={t("adminUi.users.closeCreate")}>
            <Icon name="close" size={18} />
          </button>
        )}
      </div>
      <form className="user-form ap-user-form" onSubmit={(event) => void submit(event)}>
        <div className="field">
          <label htmlFor={ids.name}>{t("users.fullName")}</label>
          <input ref={first} id={ids.name} name="name" minLength={2} maxLength={255} required autoComplete="off" />
        </div>
        <div className="field">
          <label htmlFor={ids.email}>{t("users.email")}</label>
          <input id={ids.email} name="email" type="email" required autoComplete="off" />
        </div>
        <div className="field">
          <label htmlFor={ids.role}>{t("users.role")}</label>
          <select id={ids.role} name="role" defaultValue="STUDENT">
            {ROLE_CODES.map((role) => (
              <option key={role} value={role}>
                {t(`roles.${role}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={ids.group}>{t("users.group")}</label>
          <select id={ids.group} name="group" defaultValue="">
            <option value="">{t("users.noGroup")}</option>
            {groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={ids.password}>{t("users.password")}</label>
          <input
            id={ids.password}
            name="password"
            type="password"
            minLength={PASSWORD_MIN_LENGTH}
            maxLength={128}
            required
            aria-describedby={ids.hint}
            autoComplete="new-password"
          />
          <small id={ids.hint}>{t("account.password.hint", { min: PASSWORD_MIN_LENGTH })}</small>
        </div>
        <label className="inline-check ap-inline-check" htmlFor={ids.mustChange}>
          <input id={ids.mustChange} name="mustChange" type="checkbox" defaultChecked />
          {t("users.mustChangeOnLogin")}
        </label>
        <div className="ap-form-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? t("common.loading") : t("users.submit")}
          </button>
        </div>
      </form>
      {message && <Alert tone="success">{message}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
    </section>
  );
}
