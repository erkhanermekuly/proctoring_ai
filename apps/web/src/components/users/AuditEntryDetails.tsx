import { useTranslation } from "react-i18next";

import type { AuditEntry } from "../../lib/types";

function pretty(value: Record<string, unknown>): string {
  return JSON.stringify(value, null, 2);
}

/** Old/new values of an audit entry, collapsed by default. */
export function AuditEntryDetails({ entry }: { entry: AuditEntry }) {
  const { t } = useTranslation();
  const hasOld = entry.old_values && Object.keys(entry.old_values).length > 0;
  const hasNew = entry.new_values && Object.keys(entry.new_values).length > 0;
  if (!hasOld && !hasNew) return null;
  return (
    <details className="audit-details">
      <summary>{t("audit.details")}</summary>
      {hasOld && (
        <>
          <b>{t("audit.oldValues")}</b>
          <pre>{pretty(entry.old_values ?? {})}</pre>
        </>
      )}
      {hasNew && (
        <>
          <b>{t("audit.newValues")}</b>
          <pre>{pretty(entry.new_values ?? {})}</pre>
        </>
      )}
    </details>
  );
}
