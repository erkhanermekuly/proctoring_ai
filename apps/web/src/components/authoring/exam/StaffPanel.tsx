import { useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../../hooks/useAsyncData";
import { request, sendJson } from "../../../lib/exams/http";
import { describeError } from "../../../lib/errors";
import { formatDateTime } from "../../../lib/format";
import type { StaffExam, StaffMember } from "../../../lib/types/exams";
import { AssignStaffForm } from "../../admin/AssignStaffForm";
import { Alert } from "../../Alert";
import { ConfirmDialog } from "../../ConfirmDialog";
import { EmptyState } from "../../EmptyState";
import { useMounted } from "../useMounted";

/** Exam staff with roles; owners/teachers add and revoke members (audited). */
export function StaffPanel({ exam }: { exam: StaffExam }) {
  const { t, i18n } = useTranslation();
  const mounted = useMounted();
  const staff = useAsyncData((signal) => request<StaffMember[]>(`/exams/${exam.id}/staff`, { signal }), [exam.id]);
  const [removing, setRemoving] = useState<StaffMember | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const canManage = Boolean(exam.can_manage);

  const remove = async () => {
    if (!removing) return;
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/exams/${exam.id}/staff/${removing.user_id}`, "DELETE");
      if (!mounted.current) return;
      setRemoving(null);
      staff.reload();
    } catch (cause) {
      if (mounted.current) {
        setRemoving(null);
        setError(cause);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const members = staff.data ?? [];
  return (
    <>
      <section className="ap-card table-card">
        <div className="ap-card-head">
          <h2 className="ap-card-title">
            {t("authoring.staff.title")} <span className="count">{members.length}</span>
          </h2>
        </div>
        <p className="ap-card-note">{t("authoring.staff.hint")}</p>
        {staff.error !== null && <Alert tone="error">{describeError(staff.error, t)}</Alert>}
        {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
        {staff.loading && (
          <p className="muted" role="status">
            {t("common.loading")}
          </p>
        )}
        {!staff.loading && members.length === 0 && staff.error === null && <EmptyState compact text={t("authoring.staff.none")} />}
        {members.length > 0 && (
          <table className="ap-table">
            <caption className="sr-only">{t("authoring.staff.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("authoring.staff.member")}</th>
                <th scope="col">{t("authoring.staff.role")}</th>
                <th scope="col">{t("authoring.staff.since")}</th>
                {canManage && <th scope="col">{t("common.actions")}</th>}
              </tr>
            </thead>
            <tbody>
              {members.map((member) => {
                const name = member.full_name ?? member.user_id;
                return (
                  <tr key={member.user_id}>
                    <td>
                      <b>{name}</b>
                      {member.email && <small>{member.email}</small>}
                    </td>
                    <td>{t(`roles.${member.role}`, { defaultValue: member.role })}</td>
                    <td>{formatDateTime(member.assigned_at, i18n.language)}</td>
                    {canManage && (
                      <td>
                        <button
                          type="button"
                          className="secondary small"
                          onClick={() => setRemoving(member)}
                          aria-label={t("authoring.staff.removeNamed", { name })}
                        >
                          {t("authoring.staff.remove")}
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
      {canManage && <AssignStaffForm exam={exam} onAdded={staff.reload} />}
      <ConfirmDialog
        open={removing !== null}
        title={t("authoring.staff.removeTitle")}
        confirmLabel={t("authoring.staff.remove")}
        danger
        busy={busy}
        onConfirm={() => void remove()}
        onCancel={() => setRemoving(null)}
      >
        <p>{t("authoring.staff.removeText", { name: removing?.full_name ?? removing?.user_id ?? "" })}</p>
      </ConfirmDialog>
    </>
  );
}
