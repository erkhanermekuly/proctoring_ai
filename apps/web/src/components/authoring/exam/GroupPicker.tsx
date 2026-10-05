import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { ApiError } from "../../../api";
import { useAsyncData } from "../../../hooks/useAsyncData";
import { request } from "../../../lib/exams/http";
import { describeError } from "../../../lib/errors";
import type { GroupSummary, Page } from "../../../lib/types/exams";
import { Alert } from "../../Alert";

interface GroupPickerProps {
  selected: Set<string>;
  onChange: (selected: Set<string>) => void;
}

/** Study groups (`GET /admin/groups`); assigning a group assigns its students, including those added later. */
export function GroupPicker({ selected, onChange }: GroupPickerProps) {
  const { t } = useTranslation();
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);
  const groups = useAsyncData(
    (signal) => {
      const params = new URLSearchParams({ limit: "200", offset: "0" });
      if (debounced) params.set("q", debounced);
      return request<Page<GroupSummary>>(`/admin/groups?${params.toString()}`, { signal });
    },
    [debounced],
  );
  if (groups.error instanceof ApiError && groups.error.status === 403) {
    return <p className="muted small-text">{t("authoring.assign.groupsUnavailable")}</p>;
  }
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };
  const items = groups.data?.items ?? [];
  const allShownSelected = items.length > 0 && items.every((group) => selected.has(group.id));
  const selectAll = () => onChange(new Set([...selected, ...items.map((group) => group.id)]));
  const clearAll = () => onChange(new Set());
  return (
    <div className="user-picker">
      <div className="field">
        <label htmlFor={searchId}>{t("authoring.assign.searchGroups")}</label>
        <input id={searchId} type="search" value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" />
      </div>
      {items.length > 0 && (
        <div className="ap-picker-tools">
          <button type="button" className="secondary small" onClick={allShownSelected ? clearAll : selectAll}>
            {allShownSelected ? t("authoring.assign.clearAll") : t("authoring.assign.selectAll")}
          </button>
          {selected.size > 0 && <span className="muted small-text">{t("authoring.assign.selectedGroups", { count: selected.size })}</span>}
        </div>
      )}
      {groups.error !== null && <Alert tone="error">{describeError(groups.error, t)}</Alert>}
      {groups.loading && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {!groups.loading && items.length === 0 && groups.error === null && <p className="muted small-text">{t("authoring.assign.noGroups")}</p>}
      <ul className="ap-group-picker">
        {items.map((group) => (
          <li key={group.id}>
            <label className="ap-group-option">
              <input type="checkbox" checked={selected.has(group.id)} onChange={() => toggle(group.id)} />
              <span className="ap-group-option-text">
                <b>{group.name}</b>
                <small>{t("authoring.assign.members", { count: group.member_count ?? 0 })}</small>
              </span>
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}
