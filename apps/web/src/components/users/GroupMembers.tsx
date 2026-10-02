import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, type User } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { initials } from "../../lib/format";
import { timeoutSignal } from "../../lib/time";
import type { Group, GroupMembersResult, UserList } from "../../lib/types/accounts";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { EmptyState } from "../EmptyState";
import { GroupStudentForm } from "./GroupStudentForm";
import { ImportTab } from "./ImportTab";

interface GroupMembersProps {
  group: Group;
  canManage: boolean;
  /** Only students may be added (a teacher's own group); the search is limited to them. */
  studentsOnly?: boolean;
  onChanged: () => void;
}

/**
 * Members of one group: list, removal, adding users found by search, a new student account
 * right in the group and a CSV import of students into it.
 */
export function GroupMembers({ group, canManage, studentsOnly = false, onChanged }: GroupMembersProps) {
  const { t } = useTranslation();
  const ids = { search: useId(), title: useId() };
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const mounted = useMountedRef();

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);

  const members = useAsyncData(
    (signal) =>
      api<UserList>(`/admin/groups/${encodeURIComponent(group.id)}/members?limit=500`, {
        signal: timeoutSignal(undefined, signal),
      }),
    [group.id],
  );
  const candidates = useAsyncData(
    (signal) =>
      api<UserList>(`/admin/users?${new URLSearchParams({ q: debounced, limit: "20", ...(studentsOnly ? { role: "STUDENT" } : {}) }).toString()}`, {
        signal: timeoutSignal(undefined, signal),
      }),
    [debounced, studentsOnly],
    canManage && debounced.length >= 2,
  );
  const memberIds = new Set((members.data?.items ?? []).map((user) => user.id));

  const refresh = () => {
    members.reload();
    onChanged();
  };

  const change = async (request: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await request();
      if (!mounted.current) return;
      setSelected(new Set());
      members.reload();
      onChanged();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const add = () =>
    change(() =>
      api<GroupMembersResult>(`/admin/groups/${encodeURIComponent(group.id)}/members`, {
        method: "POST",
        body: JSON.stringify({ user_ids: [...selected] }),
        signal: timeoutSignal(),
      }),
    );
  const remove = (user: User) =>
    change(() =>
      api(`/admin/groups/${encodeURIComponent(group.id)}/members/${encodeURIComponent(user.id)}`, {
        method: "DELETE",
        signal: timeoutSignal(),
      }),
    );

  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <section className="content-card ap-card ap-members" aria-labelledby={ids.title}>
      <div className="ap-card-head">
        <h2 className="ap-card-title" id={ids.title}>
          {t("groups.membersOf", { name: group.name })}
        </h2>
        {members.data && <span className="count">{t("adminUi.groups.students", { count: members.data.total })}</span>}
      </div>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {members.error !== null && <Alert tone="error">{describeError(members.error, t)}</Alert>}
      {members.data && members.data.items.length === 0 && <EmptyState compact text={t("groups.noMembers")} />}
      <ul className="member-list ap-member-list">
        {(members.data?.items ?? []).map((user) => (
          <li key={user.id}>
            <span className="ap-avatar small" aria-hidden="true">
              {initials(user.full_name)}
            </span>
            <span className="grow ap-user-text">
              <b>{user.full_name}</b>
              <small>{user.email}</small>
            </span>
            {canManage && (
              <button
                type="button"
                className="text-button small ap-danger-text"
                onClick={() => void remove(user)}
                disabled={busy}
                aria-label={t("groups.removeMember", { name: user.full_name })}
              >
                {t("groups.remove")}
              </button>
            )}
          </li>
        ))}
      </ul>
      {canManage && (
        <div className="member-add">
          <div className="field">
            <label htmlFor={ids.search}>{t("groups.addSearch")}</label>
            <input id={ids.search} type="search" value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" />
          </div>
          {candidates.data && (
            <ul className="picker-list">
              {candidates.data.items
                .filter((user) => !memberIds.has(user.id))
                .map((user) => (
                  <li key={user.id}>
                    <label className="choice">
                      <input type="checkbox" checked={selected.has(user.id)} onChange={() => toggle(user.id)} />
                      <span>
                        {user.full_name} <small className="muted">{user.email}</small>
                      </span>
                    </label>
                  </li>
                ))}
            </ul>
          )}
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void add()} disabled={busy || selected.size === 0}>
            {t("groups.addSelected", { count: selected.size })}
          </button>
        </div>
      )}
      {canManage && <GroupStudentForm group={group} onCreated={refresh} />}
      {canManage && (
        <details className="group-import-details">
          <summary>{t("groups.importStudents")}</summary>
          <ImportTab groupId={group.id} onImported={refresh} />
        </details>
      )}
    </section>
  );
}
