import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, type User } from "../../api";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import { ROLE_CODES, type TemporaryPassword } from "../../lib/types/accounts";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { ConfirmDialog } from "../ConfirmDialog";

export type UserActionKind = "roles" | "disable" | "enable" | "reset-password" | "reset-mfa" | "reset-face";

export interface UserAction {
  kind: UserActionKind;
  user: User;
}

interface UserActionDialogProps {
  action: UserAction | null;
  onClose: () => void;
  onDone: (result: { user?: User; temporary?: TemporaryPassword }) => void;
}

const DANGER: Record<UserActionKind, boolean> = {
  roles: false,
  disable: true,
  enable: false,
  "reset-password": true,
  "reset-mfa": true,
  "reset-face": true,
};

/** Confirmation of an administrative action on a user account (one dialog for the page). */
export function UserActionDialog({ action, onClose, onDone }: UserActionDialogProps) {
  const { t } = useTranslation();
  const [roles, setRoles] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const mounted = useMountedRef();

  useEffect(() => {
    setError(null);
    setRoles(new Set(action?.user.roles.map((role) => role.code) ?? []));
  }, [action]);

  if (!action) return null;
  const { kind, user } = action;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const base = `/admin/users/${encodeURIComponent(user.id)}`;
      const signal = timeoutSignal();
      if (kind === "roles") {
        const updated = await api<User>(`${base}/roles`, {
          method: "PUT",
          body: JSON.stringify({ role_codes: [...roles] }),
          signal,
        });
        if (mounted.current) onDone({ user: updated });
      } else if (kind === "reset-password") {
        const temporary = await api<TemporaryPassword>(`${base}/password-reset`, { method: "POST", signal });
        if (mounted.current) onDone({ temporary });
      } else {
        const path = kind === "reset-mfa" ? "mfa-reset" : kind === "reset-face" ? "face-reset" : kind;
        const updated = await api<User>(`${base}/${path}`, { method: "POST", signal });
        if (mounted.current) onDone({ user: updated });
      }
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const toggle = (code: string) =>
    setRoles((current) => {
      const next = new Set(current);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });

  return (
    <ConfirmDialog
      open
      title={t(`users.actions.${kind}.title`, { name: user.full_name })}
      confirmLabel={t(`users.actions.${kind}.confirm`)}
      busy={busy || (kind === "roles" && roles.size === 0)}
      danger={DANGER[kind]}
      onConfirm={() => void confirm()}
      onCancel={onClose}
    >
      <p>{t(`users.actions.${kind}.text`, { name: user.full_name, email: user.email })}</p>
      {kind === "roles" && (
        <fieldset className="role-choices">
          <legend>{t("users.colRoles")}</legend>
          {ROLE_CODES.map((code) => (
            <label key={code} className="choice">
              <input type="checkbox" checked={roles.has(code)} onChange={() => toggle(code)} />
              <span>{t(`roles.${code}`)}</span>
            </label>
          ))}
        </fieldset>
      )}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
    </ConfirmDialog>
  );
}
