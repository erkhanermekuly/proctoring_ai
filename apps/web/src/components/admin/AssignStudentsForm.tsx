import { useState } from "react";
import { useTranslation } from "react-i18next";

import { accommodationsPayload, emptyAccommodations, extraMinutes } from "../../lib/exams/accommodations";
import { requestRaw } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import type { ExamSummary } from "../../lib/types";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { AccommodationsFields } from "../authoring/exam/AccommodationsFields";
import { GroupPicker } from "../authoring/exam/GroupPicker";
import { useMounted } from "../authoring/useMounted";
import { ExamDirectory } from "./ExamDirectory";
import type { DirectoryStudent } from "../../lib/types/directory";
import { UserPicker } from "./UserPicker";

interface AssignStudentsFormProps {
  exam: ExamSummary;
  onAssigned?: () => void;
}

/** Assign students and/or groups (draft or published exam) with optional accommodations. */
export function AssignStudentsForm({ exam, onAssigned }: AssignStudentsFormProps) {
  const { t } = useTranslation();
  const mounted = useMounted();
  const [directory, setDirectory] = useState<DirectoryStudent[]>([]);
  const [students, setStudents] = useState<Set<string>>(new Set());
  const [groups, setGroups] = useState<Set<string>>(new Set());
  const [accommodations, setAccommodations] = useState(emptyAccommodations);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<unknown>(null);
  const archived = exam.status === "ARCHIVED";
  const minutes = extraMinutes(accommodations);

  const submit = async () => {
    if (minutes === null) return;
    setBusy(true);
    setError(null);
    setMessage("");
    try {
      const response = await requestRaw(`/exams/${exam.id}/assignments`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          ...(directory.length ? { directory: { logins: directory.map(row => row.login) } } : {}),
          student_ids: [...students],
          group_ids: [...groups],
          extra_time_minutes: minutes,
          accommodations: accommodationsPayload(accommodations),
        }),
      });
      const created = (await response.json()) as unknown[];
      const skipped = Number(response.headers.get("X-Skipped-Count") ?? "0");
      if (!mounted.current) return;
      setMessage(t("authoring.assign.result", { created: created.length, skipped: Number.isFinite(skipped) ? skipped : 0 }));
      setStudents(new Set());
      setDirectory([]);
      setGroups(new Set());
      setAccommodations(emptyAccommodations());
      onAssigned?.();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const selectedCount = students.size + directory.filter(s => !s.user_id || !students.has(s.user_id)).length;
  const count = selectedCount + groups.size;
  return (
    <section className="ap-card ap-assign">
      <div className="ap-card-head">
        <h2 className="ap-card-title">{t("examsAdmin.assignStudents")}</h2>
      </div>
      <p className="ap-card-note">{t("authoring.assign.hint")}</p>
      {archived && <Alert tone="info">{t("authoring.assign.archived")}</Alert>}
      <div className="ap-assign-grid">
        <div className="ap-assign-groups">
          <h3 className="ap-subtitle">
            <Icon name="group" size={18} /> {t("authoring.assign.groups")}
          </h3>
          <GroupPicker selected={groups} onChange={setGroups} />
        </div>
        <div>
          <h3 className="ap-subtitle">
            <Icon name="user" size={18} /> {t("authoring.assign.students")}
          </h3>
          <UserPicker role="STUDENT" selected={students} onChange={setStudents} />
        </div>
      </div>
      {<ExamDirectory key={exam.id} selected={directory} change={setDirectory} disabled={busy || archived} />}
      <details className="ap-details">
        <summary>{t("adminUi.participants.accommodations")}</summary>
        <AccommodationsFields value={accommodations} onChange={setAccommodations} disabled={archived} />
      </details>
      {minutes === null && <Alert tone="warning">{t("authoring.accommodations.extraTimeInvalid")}</Alert>}
      {message && <Alert tone="success">{message}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="button-row">
        <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={busy || archived || count === 0 || minutes === null}>
          {busy ? t("common.loading") : t("authoring.assign.submit", { students: selectedCount, groups: groups.size })}
        </button>
      </div>
    </section>
  );
}
