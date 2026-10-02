import { useCallback, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../../hooks/useAsyncData";
import { request, sendJson } from "../../../lib/exams/http";
import { describeError } from "../../../lib/errors";
import { formatDateTime } from "../../../lib/format";
import type { AssignmentRow, Page, RetakeResult, StaffExam } from "../../../lib/types/exams";
import { AssignStudentsForm } from "../../admin/AssignStudentsForm";
import { Alert } from "../../Alert";
import { ConfirmDialog } from "../../ConfirmDialog";
import { EmptyState } from "../../EmptyState";
import { OPEN_SESSION_STATUSES } from "../../monitoring/proctoringMode";
import { StatusBadge } from "../../StatusBadge";
import { useMounted } from "../useMounted";
import { AssignmentEditor } from "./AssignmentEditor";
import { RetakeDialog } from "./RetakeDialog";

const PAGE_SIZE = 50;

/** Прошёл экзамен и сейчас не сдаёт его: можно открыть ещё одну попытку. */
function canRetake(row: AssignmentRow): boolean {
  return row.last_session !== null && !OPEN_SESSION_STATUSES.has(row.last_session.status);
}

interface AssignmentsPanelProps {
  exam: StaffExam;
  /** Только просмотр (надзор без exams.manage): без изменения, отзыва и добавления. */
  readOnly?: boolean;
  /** Assignments were added, changed or revoked. */
  onChanged?: () => void;
}

/** Current assignments with groups, attempts and accommodations; edit, revoke, retake, add. */
export function AssignmentsPanel({ exam, readOnly = false, onChanged }: AssignmentsPanelProps) {
  const { t, i18n } = useTranslation();
  const searchId = useId();
  const mounted = useMounted();
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState<AssignmentRow | null>(null);
  const [removing, setRemoving] = useState<AssignmentRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<Map<string, AssignmentRow>>(() => new Map());
  const [retaking, setRetaking] = useState<AssignmentRow[] | null>(null);
  const [retakeDone, setRetakeDone] = useState<RetakeResult | null>(null);
  const retakeAllowed = !readOnly && exam.status === "PUBLISHED";
  const closeRetake = useCallback(() => setRetaking(null), []);
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(query.trim());
      setOffset(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [query]);

  const rows = useAsyncData(
    (signal) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (debounced) params.set("q", debounced);
      return request<Page<AssignmentRow>>(`/exams/${exam.id}/assignments?${params.toString()}`, { signal });
    },
    [exam.id, debounced, offset],
  );

  const remove = async () => {
    if (!removing) return;
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/exams/${exam.id}/assignments/${removing.id}`, "DELETE");
      if (!mounted.current) return;
      setRemoving(null);
      rows.reload();
      onChanged?.();
    } catch (cause) {
      if (mounted.current) {
        setRemoving(null);
        setError(cause);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const toggle = (row: AssignmentRow) =>
    setSelected((current) => {
      const next = new Map(current);
      if (next.has(row.id)) next.delete(row.id);
      else next.set(row.id, row);
      return next;
    });

  const page = rows.data;
  const eligible = (page?.items ?? []).filter(canRetake);
  const allSelected = eligible.length > 0 && eligible.every((row) => selected.has(row.id));
  const toggleAll = () =>
    setSelected((current) => {
      const next = new Map(current);
      for (const row of eligible) {
        if (allSelected) next.delete(row.id);
        else next.set(row.id, row);
      }
      return next;
    });
  const detectorsText = (row: AssignmentRow) =>
    (row.accommodations?.disabled_detectors ?? []).map((name) => t(`authoring.accommodations.detector.${name}`)).join(", ");
  return (
    <>
      <section className="ap-card table-card">
        <div className="ap-card-head">
          <h2 className="ap-card-title">
            {t("authoring.assignments.title")} <span className="count">{page?.total ?? 0}</span>
          </h2>
          <div className="field ap-search-field">
            <label htmlFor={searchId}>{t("authoring.assignments.search")}</label>
            <input id={searchId} type="search" value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" />
          </div>
        </div>
        {readOnly && <p className="muted small-text">{t("authoring.assignments.viewOnly")}</p>}
        {rows.error !== null && <Alert tone="error">{describeError(rows.error, t)}</Alert>}
        {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
        {retakeDone && (
          <Alert tone={retakeDone.granted.length ? "success" : "warning"}>
            {retakeDone.granted.length > 0 && t("authoring.retake.done", { count: retakeDone.granted.length })}{" "}
            {retakeDone.skipped.length > 0 && t("authoring.retake.skipped", { count: retakeDone.skipped.length })}
          </Alert>
        )}
        {retakeAllowed && selected.size > 0 && (
          <div className="retake-bar" role="region" aria-label={t("authoring.retake.selection")}>
            <span>{t("authoring.retake.selected", { count: selected.size })}</span>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setRetaking([...selected.values()])}>
              {t("authoring.retake.action")}
            </button>
            <button type="button" className="secondary small" onClick={() => setSelected(new Map())}>
              {t("authoring.retake.clear")}
            </button>
          </div>
        )}
        {rows.loading && (
          <p className="muted" role="status">
            {t("common.loading")}
          </p>
        )}
        {page && page.items.length === 0 && <EmptyState compact text={t("authoring.assignments.none")} />}
        {page && page.items.length > 0 && (
          <div className="table-scroll">
            <table className="ap-table">
              <caption className="sr-only">{t("authoring.assignments.title")}</caption>
              <thead>
                <tr>
                  {retakeAllowed && (
                    <th scope="col" className="select-col">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        disabled={eligible.length === 0}
                        onChange={toggleAll}
                        aria-label={t("authoring.retake.selectAll")}
                        title={t("authoring.retake.selectAll")}
                      />
                    </th>
                  )}
                  <th scope="col">{t("authoring.assignments.student")}</th>
                  <th scope="col">{t("authoring.assignments.groups")}</th>
                  <th scope="col">{t("authoring.assignments.attempts")}</th>
                  <th scope="col">{t("authoring.assignments.accommodations")}</th>
                  {!readOnly && <th scope="col">{t("common.actions")}</th>}
                </tr>
              </thead>
              <tbody>
                {page.items.map((row) => (
                  <tr key={row.id} className={selected.has(row.id) ? "is-selected" : undefined}>
                    {retakeAllowed && (
                      <td className="select-col">
                        {canRetake(row) && (
                          <input
                            type="checkbox"
                            checked={selected.has(row.id)}
                            onChange={() => toggle(row)}
                            aria-label={t("authoring.retake.selectNamed", { name: row.student_name })}
                          />
                        )}
                      </td>
                    )}
                    <td>
                      <b>{row.student_name}</b>
                      <small>{row.student_email}</small>
                    </td>
                    <td>{row.groups.map((group) => group.name).join(", ") || t("common.empty")}</td>
                    <td>
                      {t("authoring.assignments.attemptsUsed", { used: row.attempts_used, max: row.attempts_allowed ?? exam.max_attempts })}
                      {row.last_session && (
                        <small>
                          <StatusBadge kind="session" value={row.last_session.status} />
                        </small>
                      )}
                      {row.extra_attempts > 0 && <small className="retake-note">{t("authoring.retake.extra", { count: row.extra_attempts })}</small>}
                      {row.access_until && (
                        <small className="retake-note">{t("authoring.retake.until", { date: formatDateTime(row.access_until, i18n.language) })}</small>
                      )}
                    </td>
                    <td>
                      {row.extra_time_minutes > 0 && <span className="block">{t("authoring.assignments.extraTime", { count: row.extra_time_minutes })}</span>}
                      {detectorsText(row) && <small>{t("authoring.assignments.detectorsOff", { list: detectorsText(row) })}</small>}
                      {row.accommodations?.note && <small className="preserve-lines">{row.accommodations.note}</small>}
                      {row.extra_time_minutes === 0 && !row.accommodations && t("common.empty")}
                    </td>
                    {!readOnly && (
                      <td>
                        <span className="button-row">
                          {retakeAllowed && canRetake(row) && (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => setRetaking([row])}
                              aria-label={t("authoring.retake.actionNamed", { name: row.student_name })}
                            >
                              {t("authoring.retake.action")}
                            </button>
                          )}
                          <button
                            type="button"
                            className="secondary small"
                            onClick={() => setEditing(row)}
                            disabled={row.attempts_used > 0}
                            aria-label={t("authoring.assignments.editNamed", { name: row.student_name })}
                          >
                            {t("authoring.assignments.edit")}
                          </button>
                          <button
                            type="button"
                            className="secondary small"
                            onClick={() => setRemoving(row)}
                            disabled={row.attempts_used > 0}
                            aria-label={t("authoring.assignments.revokeNamed", { name: row.student_name })}
                          >
                            {t("authoring.assignments.revoke")}
                          </button>
                        </span>
                        {row.attempts_used > 0 && <small>{t("authoring.assignments.locked")}</small>}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {page && page.total > PAGE_SIZE && (
          <div className="pager">
            <button type="button" className="secondary small" onClick={() => setOffset((value) => Math.max(0, value - PAGE_SIZE))} disabled={offset === 0}>
              {t("authoring.pager.previous")}
            </button>
            <span aria-live="polite">
              {t("authoring.pager.range", { from: offset + 1, to: Math.min(offset + PAGE_SIZE, page.total), total: page.total })}
            </span>
            <button type="button" className="secondary small" onClick={() => setOffset((value) => value + PAGE_SIZE)} disabled={offset + PAGE_SIZE >= page.total}>
              {t("authoring.pager.next")}
            </button>
          </div>
        )}
        {editing && (
          <AssignmentEditor
            key={editing.id}
            examId={exam.id}
            row={editing}
            onSaved={() => {
              setEditing(null);
              rows.reload();
              onChanged?.();
            }}
            onCancel={() => setEditing(null)}
          />
        )}
      </section>
      {!readOnly && (
        <AssignStudentsForm
          exam={exam}
          onAssigned={() => {
            rows.reload();
            onChanged?.();
          }}
        />
      )}
      {retaking && (
        <RetakeDialog
          exam={exam}
          rows={retaking}
          onCancel={closeRetake}
          onDone={(result) => {
            setRetaking(null);
            setRetakeDone(result);
            setSelected(new Map());
            rows.reload();
            onChanged?.();
          }}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        title={t("authoring.assignments.revokeTitle")}
        confirmLabel={t("authoring.assignments.revoke")}
        danger
        busy={busy}
        onConfirm={() => void remove()}
        onCancel={() => setRemoving(null)}
      >
        <p>{t("authoring.assignments.revokeText", { name: removing?.student_name ?? "" })}</p>
      </ConfirmDialog>
    </>
  );
}
