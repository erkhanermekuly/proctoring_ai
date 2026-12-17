import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { sendJson } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import type { ExamSummary } from "../../lib/types";
import { Alert } from "../Alert";
import { useMounted } from "../authoring/useMounted";
import { UserPicker } from "./UserPicker";

type StaffRole = "TEACHER" | "PROCTOR";

interface AssignStaffFormProps {
  exam: ExamSummary;
  onAdded?: () => void;
}

/**
 * Adds exam staff. TEACHER staff co-manage the exam (edit, assign, grade); PROCTOR staff only
 * monitor sessions. Adding an existing member with another role changes the role.
 */
export function AssignStaffForm({ exam, onAdded }: AssignStaffFormProps) {
  const { t } = useTranslation();
  const roleId = useId();
  const searchId = useId();
  const hintId = useId();
  const mounted = useMounted();
  const [role, setRole] = useState<StaffRole>("PROCTOR");
  // Роль на экзамене не обязана совпадать с ролью учётной записи: преподавателя можно
  // назначить проктором этого экзамена — поэтому список для поиска выбирается отдельно.
  const [searchRole, setSearchRole] = useState<StaffRole>("PROCTOR");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<unknown>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    setMessage("");
    try {
      await sendJson(`/exams/${exam.id}/staff`, "POST", { user_ids: [...selected], role });
      if (!mounted.current) return;
      setMessage(t("examsAdmin.staffAssigned"));
      setSelected(new Set());
      onAdded?.();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="ap-card">
      <h2 className="ap-card-title">{t("examsAdmin.assignStaff")}</h2>
      <p className="ap-card-note">{t("examsAdmin.assignStaffHint")}</p>
      <div className="field inline">
        <label htmlFor={roleId}>{t("examsAdmin.staffRole")}</label>
        <select
          id={roleId}
          value={role}
          aria-describedby={hintId}
          onChange={(event) => {
            const next = event.target.value as StaffRole;
            setRole(next);
            setSearchRole(next);
            setSelected(new Set());
          }}
        >
          <option value="PROCTOR">{t("roles.PROCTOR")}</option>
          <option value="TEACHER">{t("roles.TEACHER")}</option>
        </select>
      </div>
      <div className="field inline">
        <label htmlFor={searchId}>{t("authoring.staff.searchAmong")}</label>
        <select id={searchId} value={searchRole} onChange={(event) => setSearchRole(event.target.value as StaffRole)}>
          <option value="PROCTOR">{t("authoring.staff.accounts.PROCTOR")}</option>
          <option value="TEACHER">{t("authoring.staff.accounts.TEACHER")}</option>
        </select>
      </div>
      <p className="muted small-text" id={hintId}>
        {t(`authoring.staff.roleHint.${role}`)}
      </p>
      <UserPicker key={searchRole} role={searchRole} selected={selected} onChange={setSelected} />
      {message && <Alert tone="success">{message}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="button-row">
        <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={busy || selected.size === 0}>
          {busy ? t("common.loading") : t("examsAdmin.submitStaff", { count: selected.size })}
        </button>
      </div>
    </section>
  );
}
