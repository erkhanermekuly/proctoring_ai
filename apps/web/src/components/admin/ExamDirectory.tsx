import { Icon } from "../Icon";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import type { DirectoryStatus, DirectoryStudent, DirectoryStudentList } from "../../lib/types/directory";
import { Alert } from "../Alert";

interface Props {
  selected: DirectoryStudent[];
  change: (rows: DirectoryStudent[]) => void;
  disabled: boolean;
}

export function ExamDirectory({ selected, change, disabled }: Props) {
  const { t } = useTranslation();
  const status = useAsyncData((signal) => api<DirectoryStatus>("/admin/directory", { signal }), []);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<DirectoryStudentList>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (!status.data?.enabled) return null;
  async function search() {
    if (query.trim().length < 2 || busy || disabled) return;
    setError(null);
    setBusy(true);
    setResults(undefined);
    try {
      setResults(
        await api<DirectoryStudentList>(
          "/admin/directory-students?" + new URLSearchParams({ q: query.trim() }),
        ),
      );
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }
  const choices = new Map(selected.map((s) => [s.login, s]));
  for (const row of results?.items ?? []) choices.set(row.login, row);
  return (
    <div className="ap-assign-directory">
      <h3 className="ap-subtitle">
        <Icon name="user" size={18} />
        {t(import.meta.env.VITE_DEV_INSTANCE === "true" ? "directory.lab" : "directory.title")}
      </h3>
      <div className="user-form">
        <label className="field">
          {t("directory.query")}
          <input
            type="search"
            maxLength={100}
            autoComplete="off"
            value={query}
            disabled={disabled || busy}
            onChange={(e) => {
              setQuery(e.target.value);
              setResults(undefined);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void search();
              }
            }}
          />
        </label>
        <button
          type="button"
          className="btn btn-outline-primary btn-sm"
          disabled={disabled || busy || query.trim().length < 2}
          onClick={() => void search()}
        >
          {busy ? t("common.loading") : t("directory.search")}
        </button>
      </div>
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {results && !results.items.length && <p role="status">{t("directory.nothing")}</p>}
      {choices.size > 0 && (
        <ul className="picker-list">
          {Array.from(choices.values(), (s) => {
            const checked = selected.some((x) => x.login === s.login);
            return (
              <li key={s.login}>
                <label className="choice">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled || (!checked && (!s.addable || selected.length >= 100))}
                    onChange={() =>
                      change(checked ? selected.filter((x) => x.login !== s.login) : [...selected, s])
                    }
                  />
                  <span>
                    {s.full_name}{" "}
                    <small>
                      {s.login} {!s.addable && t("directory.notStudent")}
                    </small>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {results?.truncated && <p>{t("directory.truncated")}</p>}
    </div>
  );
}
