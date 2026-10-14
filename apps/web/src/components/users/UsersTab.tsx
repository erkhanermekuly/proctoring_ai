import { useCallback, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, type User } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatNumber } from "../../lib/format";
import { PERMISSIONS, can } from "../../lib/permissions";
import { timeoutSignal } from "../../lib/time";
import type { Group, TemporaryPassword, UserList } from "../../lib/types/accounts";
import { Alert } from "../Alert";
import { CreateUserForm } from "../admin/CreateUserForm";
import { UserTable } from "../admin/UserTable";
import { Icon } from "../Icon";
import { Pagination } from "./Pagination";
import { TemporaryPasswordDialog } from "./TemporaryPasswordDialog";
import { UserActionDialog, type UserAction, type UserActionKind } from "./UserActionDialog";
import { UserActionsMenu } from "./UserActionsMenu";

const PAGE_SIZE = 50;
/** Role segments of the list (committee accounts are counted in «All»). */
const ROLE_SEGMENTS = ["", "STUDENT", "TEACHER", "PROCTOR", "ADMINISTRATOR"] as const;

interface UsersTabProps {
  currentUser: User;
  groups: Group[];
  /** The «new user» form is open (the page header button opens it). */
  createOpen: boolean;
  onCreateOpenChange: (open: boolean) => void;
}

/** Paginated user list with role segments, filters, creation and account actions. */
export function UsersTab({ currentUser, groups, createOpen, onCreateOpenChange }: UsersTabProps) {
  const { t, i18n } = useTranslation();
  const ids = { status: useId(), group: useId(), search: useId(), title: useId() };
  const [role, setRole] = useState("");
  const [status, setStatus] = useState("");
  const [group, setGroup] = useState("");
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [offset, setOffset] = useState(0);
  const [action, setAction] = useState<UserAction | null>(null);
  const [temporary, setTemporary] = useState<{ user: User; password: TemporaryPassword } | null>(null);
  const [message, setMessage] = useState("");
  const manage = can(currentUser, PERMISSIONS.usersManage);
  const manageRoles = can(currentUser, PERMISSIONS.usersRolesManage);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(query.trim());
      setOffset(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [query]);
  const filter = (setter: (value: string) => void) => (value: string) => {
    setter(value);
    setOffset(0);
  };

  const params = useCallback(
    (extra: Record<string, string>) => {
      const search = new URLSearchParams(extra);
      if (status) search.set("status", status);
      if (group) search.set("group_id", group);
      if (debounced) search.set("q", debounced);
      return search.toString();
    },
    [status, group, debounced],
  );

  const users = useAsyncData(
    async (signal) => {
      const extra: Record<string, string> = { limit: String(PAGE_SIZE), offset: String(offset) };
      if (role) extra.role = role;
      return api<UserList>(`/admin/users?${params(extra)}`, { signal: timeoutSignal(undefined, signal) });
    },
    [role, params, offset],
  );
  // Счётчики сегментов — `total` того же запроса с limit=1 для каждой роли (с учётом фильтров).
  const counts = useAsyncData(
    async (signal) => {
      const totals = await Promise.all(
        ROLE_SEGMENTS.map((code) =>
          api<UserList>(`/admin/users?${params({ limit: "1", offset: "0", ...(code ? { role: code } : {}) })}`, {
            signal: timeoutSignal(undefined, signal),
          }).then((page) => page.total),
        ),
      );
      return Object.fromEntries(ROLE_SEGMENTS.map((code, index) => [code, totals[index]])) as Record<string, number>;
    },
    [params],
  );

  const reload = () => {
    users.reload();
    counts.reload();
  };
  const open = (kind: UserActionKind, user: User) => {
    setMessage("");
    setAction({ kind, user });
  };
  const closeTemporary = useCallback(() => setTemporary(null), []);

  const renderActions = (user: User) => {
    const self = user.id === currentUser.id;
    const name = user.full_name;
    const item = (kind: UserActionKind, icon: Parameters<typeof Icon>[0]["name"], danger = false) => (
      <button key={kind} type="button" className={danger ? "ap-menu-item danger-item" : "ap-menu-item"} onClick={() => open(kind, user)} aria-label={t(`users.actions.${kind}.label`, { name })}>
        <Icon name={icon} size={18} />
        {t(`users.actions.${kind}.button`)}
      </button>
    );
    const toggle = user.status === "ACTIVE" ? "disable" : "enable";
    const entries = [
      manageRoles && item("roles", "users"),
      manage && !self && item("reset-password", "lock"),
      manage && !self && user.mfa_enabled && item("reset-mfa", "shield"),
      manage && !self && user.face_enrolled && item("reset-face", "face"),
      manage && !self && item(toggle, toggle === "disable" ? "stop" : "check", toggle === "disable"),
    ].filter(Boolean);
    if (!entries.length) return null;
    return <UserActionsMenu name={name}>{entries}</UserActionsMenu>;
  };

  const page = users.data;
  const total = counts.data;
  return (
    <>
      {can(currentUser, PERMISSIONS.usersCreate) && createOpen && (
        <CreateUserForm groups={groups} onCreated={reload} onClose={() => onCreateOpenChange(false)} />
      )}
      <section className="ap-card ap-users-card" aria-labelledby={ids.title}>
        <h2 className="sr-only" id={ids.title}>
          {t("users.list")}
        </h2>
        <div className="ap-users-toolbar">
          <div className="segmented tinted" role="group" aria-label={t("users.filterRole")}>
            {ROLE_SEGMENTS.map((code) => (
              <button key={code || "all"} type="button" aria-pressed={role === code} onClick={() => filter(setRole)(code)}>
                {code ? t(`adminUi.users.segment.${code}`) : t("adminUi.users.segment.ALL")}
                {total && <span className="ap-seg-count"> · {formatNumber(total[code] ?? 0, i18n.language)}</span>}
              </button>
            ))}
          </div>
          <div className="ap-users-filters">
            <label className="sr-only" htmlFor={ids.status}>
              {t("users.filterStatus")}
            </label>
            <select id={ids.status} className="ap-compact-select" value={status} onChange={(event) => filter(setStatus)(event.target.value)}>
              <option value="">{t("users.allStatuses")}</option>
              <option value="ACTIVE">{t("users.ACTIVE")}</option>
              <option value="DISABLED">{t("users.DISABLED")}</option>
            </select>
            <label className="sr-only" htmlFor={ids.group}>
              {t("users.filterGroup")}
            </label>
            <select id={ids.group} className="ap-compact-select" value={group} onChange={(event) => filter(setGroup)(event.target.value)}>
              <option value="">{t("users.allGroups")}</option>
              {groups.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
            <label className="ap-search" htmlFor={ids.search}>
              <Icon name="search" size={18} />
              <span className="sr-only">{t("users.search")}</span>
              <input
                id={ids.search}
                type="search"
                value={query}
                placeholder={t("adminUi.users.searchPlaceholder")}
                onChange={(event) => setQuery(event.target.value)}
                autoComplete="off"
              />
            </label>
          </div>
        </div>
        {message && <Alert tone="success">{message}</Alert>}
        {users.error !== null && <Alert tone="error">{describeError(users.error, t)}</Alert>}
        {users.loading && !page && (
          <p className="muted" role="status">
            {t("common.loading")}
          </p>
        )}
        {page && <UserTable users={page.items} detailed={manage} actions={manage || manageRoles ? renderActions : undefined} />}
        {page && <Pagination total={page.total} limit={page.limit} offset={page.offset} onChange={setOffset} label={t("users.pagination")} />}
      </section>
      <UserActionDialog
        action={action}
        onClose={() => setAction(null)}
        onDone={(result) => {
          const done = action;
          setAction(null);
          if (done && result.temporary) setTemporary({ user: done.user, password: result.temporary });
          else if (done) setMessage(t(`users.actions.${done.kind}.done`, { name: done.user.full_name }));
          reload();
        }}
      />
      <TemporaryPasswordDialog user={temporary?.user ?? null} password={temporary?.password.temporary_password ?? null} expiresAt={temporary?.password.expires_at} onClose={closeTemporary} />
    </>
  );
}
