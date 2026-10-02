import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { describeError } from "../../lib/errors";
import { csvDownload } from "../../lib/lists";
import { XlsxError } from "../../lib/xlsx";
import { timeoutSignal } from "../../lib/time";
import type { ImportResult } from "../../lib/types/accounts";
import { useMountedRef } from "../account/useMountedRef";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { ImportSummary } from "./ImportSummary";
import { credentialsWorkbook, importFileBody, templateWorkbook } from "./importWorkbook";

const IMPORT_TIMEOUT_MS = 120_000;
const MAX_FILE_BYTES = 1024 * 1024;

interface ImportTabProps {
  onImported: () => void;
  /** Import students into this group (owner teacher or administrator) instead of any users. */
  groupId?: string;
}

/**
 * Import of users from Excel (.xlsx, converted to CSV in the browser) or CSV: dry run preview
 * first, then the import and one-time credentials (downloaded as Excel).
 */
export function ImportTab({ onImported, groupId }: ImportTabProps) {
  const { t } = useTranslation();
  const ids = { file: useId(), hint: useId() };
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [localError, setLocalError] = useState("");
  const mounted = useMountedRef();

  const send = async (dryRun: boolean) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    setLocalError("");
    try {
      let body: Blob;
      try {
        body = await importFileBody(file);
      } catch (cause) {
        // Файл не читается как книга Excel (повреждён или это .xls/.xlsb под видом .xlsx).
        if (mounted.current) setLocalError(t(cause instanceof XlsxError && cause.code === "EMPTY" ? "import.xlsx.empty" : "import.xlsx.unreadable"));
        return;
      }
      const endpoint = groupId ? `/admin/groups/${encodeURIComponent(groupId)}/import` : "/admin/users/import";
      const response = await api<ImportResult>(`${endpoint}?dry_run=${dryRun ? "true" : "false"}`, {
        method: "POST",
        body,
        headers: { "Content-Type": "text/csv" },
        signal: timeoutSignal(IMPORT_TIMEOUT_MS),
      });
      if (!mounted.current) return;
      if (dryRun) setPreview(response);
      else {
        setResult(response);
        setPreview(null);
        onImported();
      }
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const choose = (selected: File | null) => {
    setPreview(null);
    setResult(null);
    setError(null);
    setLocalError("");
    if (selected && selected.size > MAX_FILE_BYTES) {
      setLocalError(t("import.tooLarge"));
      setFile(null);
      return;
    }
    setFile(selected);
  };

  const downloadCredentials = () => {
    if (!result) return;
    csvDownload(credentialsWorkbook(t, result.credentials), "credentials.xlsx");
  };

  const fatal = preview?.errors.some((item) => item.line === 1 && item.code.startsWith("CSV_")) ?? false;
  const hints = groupId
    ? ["import.groupFormatColumns", "import.groupFormatStudents", "import.formatPasswords", "import.groupFormatExisting"]
    : ["import.formatColumns", "import.formatRoles", "import.formatPasswords", "import.formatExisting"];
  return (
    <section className={groupId ? "group-import" : "ap-card ap-import"}>
      {groupId ? (
        <h4>{t("import.groupTitle")}</h4>
      ) : (
        <h2 className="ap-card-title">
          <Icon name="upload" size={18} /> {t("import.title")}
        </h2>
      )}
      <p className="ap-card-note">{t("import.intro")}</p>
      <ul className="import-format" id={ids.hint}>
        {hints.map((key) => (
          <li key={key}>{t(key)}</li>
        ))}
      </ul>
      <div className="button-row">
        <button
          type="button"
          className="tonal small"
          onClick={() =>
            csvDownload(
              templateWorkbook(t, Boolean(groupId), hints.map((key) => t(key))),
              groupId ? "students-template.xlsx" : "users-template.xlsx",
            )
          }
        >
          {t("import.template")}
        </button>
      </div>
      <div className="field">
        <label htmlFor={ids.file}>{t("import.file")}</label>
        <input
          id={ids.file}
          type="file"
          accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          aria-describedby={ids.hint}
          onChange={(event) => choose(event.target.files?.[0] ?? null)}
        />
      </div>
      {localError && <Alert tone="error">{localError}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      <div className="button-row">
        <button type="button" className="secondary" onClick={() => void send(true)} disabled={!file || busy}>
          {busy && !preview ? t("common.loading") : t("import.check")}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void send(false)}
          disabled={!file || !preview || fatal || preview.created + preview.memberships_added === 0 || busy}
        >
          {busy && preview ? t("import.importing") : t("import.run")}
        </button>
      </div>
      {preview && <ImportSummary result={preview} />}
      {result && (
        <>
          <ImportSummary result={result} />
          {result.credentials.length > 0 && (
            <>
              <Alert tone="warning">{t("import.credentialsOnce", { count: result.credentials.length })}</Alert>
              <button type="button" className="btn btn-primary" onClick={downloadCredentials}>
                {t("import.downloadCredentials")}
              </button>
            </>
          )}
        </>
      )}
    </section>
  );
}
