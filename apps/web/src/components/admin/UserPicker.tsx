import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { isAbortError, type User } from "../../api";
import { request } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import type { Page } from "../../lib/types/exams";
import { Alert } from "../Alert";
import { EmptyState } from "../EmptyState";
import { useMounted } from "../authoring/useMounted";

interface UserPickerProps {
  role: string;
  selected: Set<string>;
  onChange: (selected: Set<string>) => void;
}

const PAGE_SIZE = 50;
const BULK_PAGE_SIZE = 200;
/** Upper bound for "select all matching" (the API pages by 200). */
export const SELECT_ALL_LIMIT = 2000;

function fetchUsers(role: string, query: string, offset: number, limit: number, signal?: AbortSignal): Promise<Page<User>> {
  const params = new URLSearchParams({ role, limit: String(limit), offset: String(offset) });
  if (query) params.set("q", query);
  return request<Page<User>>(`/admin/users?${params.toString()}`, { signal });
}

/**
 * Searchable, paginated checkbox list backed by `GET /admin/users?role=&q=&limit=&offset=`.
 * "Select all" either takes the users shown or every user matching the search (up to 2000).
 */
export function UserPicker({ role, selected, onChange }: UserPickerProps) {
  const { t } = useTranslation();
  const searchId = useId();
  const statusId = useId();
  const mounted = useMounted();
  const controller = useRef<AbortController | null>(null);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [users, setUsers] = useState<User[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [bulk, setBulk] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);

  const load = useCallback(
    async (offset: number) => {
      controller.current?.abort();
      const own = new AbortController();
      controller.current = own;
      setLoading(true);
      setError(null);
      try {
        const page = await fetchUsers(role, debounced, offset, PAGE_SIZE, own.signal);
        if (own.signal.aborted) return;
        setUsers((current) => (offset === 0 ? page.items : [...current, ...page.items]));
        setTotal(page.total);
      } catch (cause) {
        if (!own.signal.aborted && !isAbortError(cause)) setError(cause);
      } finally {
        if (!own.signal.aborted) setLoading(false);
      }
    },
    [role, debounced],
  );

  useEffect(() => {
    void load(0);
    return () => controller.current?.abort();
  }, [load]);

  const selectAllMatching = async () => {
    setBulk(true);
    setError(null);
    try {
      const ids: string[] = [];
      for (let offset = 0; offset < Math.min(total, SELECT_ALL_LIMIT); offset += BULK_PAGE_SIZE) {
        const page = await fetchUsers(role, debounced, offset, BULK_PAGE_SIZE);
        ids.push(...page.items.map((user) => user.id));
        if (page.items.length < BULK_PAGE_SIZE) break;
      }
      if (mounted.current) onChange(new Set([...selected, ...ids]));
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBulk(false);
    }
  };

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };

  return (
    <div className="user-picker">
      <div className="field">
        <label htmlFor={searchId}>{t("examsAdmin.searchUsers")}</label>
        <input id={searchId} type="search" value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" aria-describedby={statusId} />
      </div>
      <p className="muted small-text" id={statusId} aria-live="polite">
        {t("authoring.picker.usersStatus", { shown: users.length, total, selected: selected.size })}
      </p>
      <div className="picker-actions">
        <button type="button" className="secondary small" onClick={() => onChange(new Set([...selected, ...users.map((user) => user.id)]))} disabled={users.length === 0}>
          {t("authoring.picker.selectShown", { count: users.length })}
        </button>
        {total > users.length && (
          <button type="button" className="secondary small" onClick={() => void selectAllMatching()} disabled={bulk || loading}>
            {bulk ? t("common.loading") : t("authoring.picker.selectMatching", { count: Math.min(total, SELECT_ALL_LIMIT) })}
          </button>
        )}
        <button type="button" className="secondary small" onClick={() => onChange(new Set())} disabled={selected.size === 0}>
          {t("examsAdmin.clearSelection")}
        </button>
      </div>
      {total > SELECT_ALL_LIMIT && <p className="muted small-text">{t("authoring.picker.selectLimit", { limit: SELECT_ALL_LIMIT })}</p>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {!loading && users.length === 0 && error === null && <EmptyState compact text={t("examsAdmin.noUsers")} />}
      <ul className="picker-list">
        {users.map((user) => (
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
      {loading && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {!loading && users.length < total && (
        <button type="button" className="secondary small" onClick={() => void load(users.length)}>
          {t("authoring.picker.loadMore")}
        </button>
      )}
    </div>
  );
}
