import { useState } from "react";
import { useTranslation } from "react-i18next";

import type { ImportedStudent } from "../../lib/types/accounts";
import { StatusBadge } from "../StatusBadge";

/**
 * Students who got into the system by the import, shown right after it: new accounts with
 * their one-time password (shown only now — the server keeps the hash), existing students
 * added to the group without a password.
 */
export function ImportedStudents({ students }: { students: ImportedStudent[] }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<string | null>(null);

  const copy = async (student: ImportedStudent) => {
    if (!student.temporary_password) return;
    try {
      await navigator.clipboard.writeText(student.temporary_password);
      setCopied(student.user_id);
    } catch {
      /* clipboard unavailable: the password stays visible */
    }
  };

  return (
    <div className="imported-students">
      <h4>{t("import.studentsTitle", { count: students.length })}</h4>
      <ul className="imported-list" aria-label={t("import.studentsCaption")}>
        {students.map((student) => (
          <li key={student.user_id}>
            <div className="imported-head">
              <strong>{student.full_name}</strong>
              <StatusBadge
                kind="plain"
                value={t(`import.studentStatuses.${student.status}`)}
                tone={student.status === "CREATED" ? "success" : "neutral"}
              />
            </div>
            <span className="muted">{student.email}</span>
            {student.temporary_password ? (
              <span className="secret-row">
                <code aria-label={t("import.credentialsPassword")}>{student.temporary_password}</code>
                <button type="button" className="secondary small" onClick={() => void copy(student)}>
                  {copied === student.user_id ? t("users.temporary.copied") : t("users.temporary.copy")}
                </button>
              </span>
            ) : (
              <small className="muted">
                {student.status === "CREATED" ? t("import.passwordFromFile") : t("import.passwordUnchanged")}
              </small>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
