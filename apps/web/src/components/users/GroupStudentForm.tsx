import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api, type User } from "../../api";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import type { Group, GroupStudentCreated } from "../../lib/types/accounts";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { TemporaryPasswordDialog } from "./TemporaryPasswordDialog";

interface GroupStudentFormProps {
  group: Group;
  onCreated: () => void;
}

/**
 * A new student account created directly in the group (role STUDENT only). The temporary
 * password is shown once; at first sign-in the student changes it and takes the reference
 * face photo.
 */
export function GroupStudentForm({ group, onCreated }: GroupStudentFormProps) {
  const { t } = useTranslation();
  const ids = { email: useId(), name: useId(), title: useId() };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [created, setCreated] = useState<{ user: User; password: string; expiresAt: string | null } | null>(null);
  const [message, setMessage] = useState("");
  const mounted = useMountedRef();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError(null);
    setMessage("");
    try {
      const student = await api<GroupStudentCreated>(`/admin/groups/${encodeURIComponent(group.id)}/students`, {
        method: "POST",
        body: JSON.stringify({ email: data.get("email"), full_name: data.get("full_name") }),
        signal: timeoutSignal(),
      });
      if (!mounted.current) return;
      form.reset();
      setMessage(t("groups.studentCreated", { name: student.full_name }));
      if (student.temporary_password) {
        const user: User = { id: student.user_id, organization_id: "", email: student.email, full_name: student.full_name, status: "ACTIVE", roles: [] };
        setCreated({ user, password: student.temporary_password, expiresAt: student.expires_at });
      }
      onCreated();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <div className="member-add" aria-labelledby={ids.title}>
      <h4 id={ids.title}>{t("groups.newStudent")}</h4>
      <form className="user-form" onSubmit={(event) => void submit(event)}>
        <div className="field">
          <label htmlFor={ids.name}>{t("groups.studentName")}</label>
          <input id={ids.name} name="full_name" required minLength={2} maxLength={255} autoComplete="off" />
        </div>
        <div className="field">
          <label htmlFor={ids.email}>{t("groups.studentEmail")}</label>
          <input id={ids.email} name="email" type="email" required maxLength={320} autoComplete="off" />
        </div>
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
          {t("groups.createStudent")}
        </button>
      </form>
      <p className="muted small-text">{t("groups.newStudentHint")}</p>
      {message && <Alert tone="success">{message}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <TemporaryPasswordDialog user={created?.user ?? null} password={created?.password ?? null} expiresAt={created?.expiresAt} onClose={() => setCreated(null)} />
    </div>
  );
}
