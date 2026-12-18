import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import type { Group } from "../../lib/types/accounts";
import type { DirectoryStatus, DirectoryStudentList, DirectoryStudentsResult } from "../../lib/types/directory";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { StatusBadge } from "../StatusBadge";

interface DirectoryStudentPickerProps {
  group: Group;
  onAdded: () => void;
}

/**
 * Students of the university Active Directory added to the group before their first sign-in:
 * search by login, surname or name (on submit — every search goes to the domain controller),
 * then «Add selected». Accounts are created right away; students sign in with their
 * university login and password. Shown only when the organization signs in through AD.
 */
export function DirectoryStudentPicker({ group, onAdded }: DirectoryStudentPickerProps) {
  const { t } = useTranslation();
  const ids = { query: useId(), title: useId() };
  const [results, setResults] = useState<DirectoryStudentList | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState("");
  const mounted = useMountedRef();
  const status = useAsyncData((signal) => api<DirectoryStatus>("/admin/directory", { signal: timeoutSignal(undefined, signal) }), []);
  const base = `/admin/groups/${encodeURIComponent(group.id)}/directory-students`;

  if (!status.data?.enabled) return null;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setMessage("");
    try {
      await action();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const search = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const query = String(new FormData(event.currentTarget).get("q") ?? "").trim();
    if (query.length < 2) return;
    void run(async () => {
      const found = await api<DirectoryStudentList>(`${base}?${new URLSearchParams({ q: query }).toString()}`, {
        signal: timeoutSignal(),
      });
      if (!mounted.current) return;
      setResults(found);
      setSelected(new Set());
    });
  };

  const add = () =>
    void run(async () => {
      const logins = [...selected];
      const result = await api<DirectoryStudentsResult>(base, {
        method: "POST",
        body: JSON.stringify({ logins }),
        signal: timeoutSignal(),
      });
      if (!mounted.current) return;
      setMessage(t("directory.added", { added: result.added, created: result.created }));
      setResults((current) =>
        current && {
          ...current,
          items: current.items.map((item) => (selected.has(item.login) ? { ...item, in_group: true } : item)),
        },
      );
      setSelected(new Set());
      onAdded();
    });

  const toggle = (login: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(login)) next.delete(login);
      else next.add(login);
      return next;
    });

  return (
    <div className="member-add" aria-labelledby={ids.title}>
      <h4 id={ids.title}>{import.meta.env.VITE_DEV_INSTANCE === "true" ? t("directory.lab") : t("directory.title")}</h4>
      <form className="user-form" role="search" onSubmit={search}>
        <div className="field">
          <label htmlFor={ids.query}>{t("directory.query")}</label>
          <input id={ids.query} name="q" type="search" required minLength={2} maxLength={100} autoComplete="off" spellCheck={false} />
        </div>
        <button type="submit" className="btn btn-outline-primary btn-sm" disabled={busy}>
          {t("directory.search")}
        </button>
      </form>
      <p className="muted small-text">{t("directory.hint")}</p>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {message && <Alert tone="success">{message}</Alert>}
      {results && results.items.length === 0 && <p className="muted small-text">{t("directory.nothing")}</p>}
      {results && results.items.length > 0 && (
        <ul className="picker-list">
          {results.items.map((student) => {
            const available = student.addable && !student.in_group;
            return (
              <li key={student.login}>
                <label className="choice">
                  <input type="checkbox" checked={selected.has(student.login)} onChange={() => toggle(student.login)} disabled={!available || busy} />
                  <span>
                    {student.full_name} <small className="muted">{student.login}</small>
                  </span>
                  {student.in_group && <StatusBadge kind="plain" value={t("directory.inGroup")} tone="success" />}
                  {!student.in_group && !student.addable && <StatusBadge kind="plain" value={t("directory.notStudent")} tone="muted" />}
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {results?.truncated && <p className="muted small-text">{t("directory.truncated")}</p>}
      {results && results.items.length > 0 && (
        <button type="button" className="btn btn-primary btn-sm" onClick={add} disabled={busy || selected.size === 0}>
          {t("directory.addSelected", { count: selected.size })}
        </button>
      )}
    </div>
  );
}
