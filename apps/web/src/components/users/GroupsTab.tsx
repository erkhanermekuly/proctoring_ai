import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { describeError } from "../../lib/errors";
import { timeoutSignal } from "../../lib/time";
import type { Group } from "../../lib/types/accounts";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { ConfirmDialog } from "../ConfirmDialog";
import { EmptyState } from "../EmptyState";
import { Icon } from "../Icon";
import { GroupMembers } from "./GroupMembers";

interface GroupsTabProps {
  groups: Group[];
  /** May create groups (administrator: any; teacher: own). */
  canCreate: boolean;
  /** Teacher's own groups: only students are added. */
  studentsOnly?: boolean;
  onChanged: () => void;
}

/** Whether the current user may change this group (the server decides; older servers — creator right). */
function manageable(group: Group, fallback: boolean): boolean {
  return group.can_manage ?? fallback;
}

/** Study groups: create, rename, delete and manage members (ТЗ §10). */
export function GroupsTab({ groups, canCreate, studentsOnly = false, onChanged }: GroupsTabProps) {
  const { t } = useTranslation();
  const ids = { name: useId(), code: useId(), rename: useId(), createTitle: useId(), listTitle: useId() };
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<Group | null>(null);
  const [newName, setNewName] = useState("");
  const [deleting, setDeleting] = useState<Group | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const mounted = useMountedRef();
  const selected = groups.find((group) => group.id === selectedId) ?? null;

  const run = async (request: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await request();
      if (!mounted.current) return;
      after?.();
      onChanged();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void run(
      () =>
        api<Group>("/admin/groups", {
          method: "POST",
          body: JSON.stringify({ name: data.get("name"), code: data.get("code") || null }),
          signal: timeoutSignal(),
        }),
      () => form.reset(),
    );
  };

  const rename = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!renaming) return;
    const target = renaming;
    void run(
      () =>
        api<Group>(`/admin/groups/${encodeURIComponent(target.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ name: newName }),
          signal: timeoutSignal(),
        }),
      () => setRenaming(null),
    );
  };

  return (
    <>
      {canCreate && (
        <section className="ap-card" aria-labelledby={ids.createTitle}>
          <h2 className="ap-card-title" id={ids.createTitle}>
            <Icon name="plus" size={18} /> {t("groups.create")}
          </h2>
          <form className="ap-inline-form" onSubmit={create}>
            <div className="field grow">
              <label htmlFor={ids.name}>{t("groups.name")}</label>
              <input id={ids.name} name="name" required maxLength={255} autoComplete="off" />
            </div>
            <div className="field">
              <label htmlFor={ids.code}>{t("groups.code")}</label>
              <input id={ids.code} name="code" maxLength={64} autoComplete="off" />
            </div>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {t("groups.submit")}
            </button>
          </form>
        </section>
      )}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="ap-groups-layout">
        <section className="ap-card table-card" aria-labelledby={ids.listTitle}>
          <div className="ap-card-head">
            <h2 className="ap-card-title" id={ids.listTitle}>
              {t("groups.list")} <span className="count">{groups.length}</span>
            </h2>
          </div>
          {groups.length === 0 ? (
            <EmptyState compact text={t("groups.none")} />
          ) : (
            <div className="ap-table-scroll">
              <table className="ap-table">
                <caption className="sr-only">{t("groups.list")}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t("groups.name")}</th>
                    <th scope="col">{t("groups.members")}</th>
                    <th scope="col">
                      <span className="sr-only">{t("common.actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map((group) => (
                    <tr key={group.id} className={group.id === selectedId ? "selected" : undefined}>
                      <td>
                        <div className="ap-exam-cell">
                          <span className="ap-exam-icon" aria-hidden="true">
                            <Icon name="group" size={20} />
                          </span>
                          <span>
                            <b>{group.name}</b>
                            {group.code && <small>{group.code}</small>}
                          </span>
                        </div>
                      </td>
                      <td>
                        <span className="ap-member-count">{t("adminUi.groups.students", { count: group.member_count })}</span>
                      </td>
                      <td className="ap-cell-action">
                        <span className="row-buttons ap-row-buttons">
                          <button
                            type="button"
                            className={group.id === selectedId ? "tonal small" : "secondary small"}
                            aria-pressed={group.id === selectedId}
                            aria-label={t("groups.openMembers", { name: group.name })}
                            onClick={() => setSelectedId(group.id)}
                          >
                            {group.id === selectedId ? <Icon name="check" size={16} /> : null}
                            {t("groups.membersButton")}
                          </button>
                          {manageable(group, canCreate) && (
                            <button
                              type="button"
                              className="text-button small"
                              aria-label={t("groups.renameLabel", { name: group.name })}
                              onClick={() => {
                                setRenaming(group);
                                setNewName(group.name);
                              }}
                            >
                              {t("groups.rename")}
                            </button>
                          )}
                          {manageable(group, canCreate) && (
                            <button
                              type="button"
                              className="text-button small ap-danger-text"
                              aria-label={t("groups.deleteLabel", { name: group.name })}
                              onClick={() => setDeleting(group)}
                            >
                              {t("groups.delete")}
                            </button>
                          )}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {renaming && (
            <form className="ap-inline-form" onSubmit={rename}>
              <div className="field grow">
                <label htmlFor={ids.rename}>{t("groups.newName", { name: renaming.name })}</label>
                <input id={ids.rename} value={newName} onChange={(event) => setNewName(event.target.value)} required maxLength={255} />
              </div>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {t("common.save")}
              </button>
              <button type="button" className="secondary" onClick={() => setRenaming(null)}>
                {t("common.cancel")}
              </button>
            </form>
          )}
        </section>
        {selected ? (
          <GroupMembers
            key={selected.id}
            group={selected}
            canManage={manageable(selected, canCreate)}
            studentsOnly={studentsOnly}
            onChanged={onChanged}
          />
        ) : (
          <section className="ap-card ap-empty-card">
            <span className="ap-empty-icon" aria-hidden="true">
              <Icon name="group" size={28} />
            </span>
            <p>{t("groups.pick")}</p>
            <p className="muted small-text">{t("groups.pickHint")}</p>
          </section>
        )}
      </div>
      <ConfirmDialog
        open={deleting !== null}
        title={t("groups.deleteTitle", { name: deleting?.name ?? "" })}
        confirmLabel={t("groups.delete")}
        danger
        busy={busy}
        onCancel={() => setDeleting(null)}
        onConfirm={() => {
          const target = deleting;
          if (!target) return;
          void run(
            () => api(`/admin/groups/${encodeURIComponent(target.id)}`, { method: "DELETE", signal: timeoutSignal() }),
            () => {
              setDeleting(null);
              if (selectedId === target.id) setSelectedId(null);
            },
          );
        }}
      >
        <p>{t("groups.deleteText", { count: deleting?.member_count ?? 0 })}</p>
      </ConfirmDialog>
    </>
  );
}
