import { useTranslation } from "react-i18next";

import type { ImportResult } from "../../lib/types/accounts";

/** Counters and per-line errors of an import (dry run or real). */
export function ImportSummary({ result }: { result: ImportResult }) {
  const { t } = useTranslation();
  return (
    <div className="import-summary" role="status">
      <h4>{result.dry_run ? t("import.previewTitle") : t("import.resultTitle")}</h4>
      <dl className="summary-list">
        <dt>{result.dry_run ? t("import.willCreate") : t("import.created")}</dt>
        <dd>{result.created}</dd>
        <dt>{t("import.skipped")}</dt>
        <dd>{result.skipped}</dd>
        <dt>{t("import.groupsCreated")}</dt>
        <dd>{result.groups_created}</dd>
        <dt>{t("import.memberships")}</dt>
        <dd>{result.memberships_added}</dd>
        <dt>{t("import.errors")}</dt>
        <dd>{result.errors.length}</dd>
      </dl>
      {result.errors.length > 0 && (
        <table>
          <caption className="sr-only">{t("import.errorsCaption")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("import.line")}</th>
              <th scope="col">{t("users.email")}</th>
              <th scope="col">{t("import.problem")}</th>
            </tr>
          </thead>
          <tbody>
            {result.errors.map((item) => (
              <tr key={`${item.line}-${item.code}`}>
                <td>{item.line}</td>
                <td>{item.email ?? t("common.empty")}</td>
                <td>
                  {t(`import.errorCodes.${item.code}`, { defaultValue: item.code })}
                  {item.code === "PASSWORD_TOO_WEAK" && (
                    <small>
                      {item.message
                        .split(",")
                        .map((reason) => t(`account.password.reasons.${reason.trim()}`, { defaultValue: reason.trim() }))
                        .join(" ")}
                    </small>
                  )}
                  {item.code === "ROLE_UNKNOWN" && <small>{item.message}</small>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
