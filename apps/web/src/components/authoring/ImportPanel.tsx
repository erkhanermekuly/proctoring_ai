import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { sendJson } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import { EXPORT_FORMAT, type ImportResult } from "../../lib/types/exams";
import { Alert } from "../Alert";
import { ProblemList } from "./ProblemList";
import { useMounted } from "./useMounted";

const MAX_FILE_BYTES = 5 * 1024 * 1024;

interface ImportPanelProps {
  bankId: string;
  onImported: () => void;
}

/** Import from a `proctoring-questions/v1` file: server-side dry run first, then import. */
export function ImportPanel({ bankId, onImported }: ImportPanelProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const hintId = useId();
  const mounted = useMounted();
  const input = useRef<HTMLInputElement>(null);
  const [importDocument, setImportDocument] = useState<unknown>(null);
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const check = async (file: File) => {
    setPreview(null);
    setResult(null);
    setError(null);
    setNotice("");
    if (file.size > MAX_FILE_BYTES) {
      setNotice(t("authoring.import.tooLarge"));
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      setNotice(t("authoring.import.notJson"));
      return;
    }
    if (!parsed || typeof parsed !== "object" || (parsed as { format?: unknown }).format !== EXPORT_FORMAT) {
      setNotice(t("authoring.import.wrongFormat", { format: EXPORT_FORMAT }));
      return;
    }
    setBusy(true);
    try {
      const dryRun = await sendJson<ImportResult>(`/question-banks/${bankId}/import?dry_run=true`, "POST", parsed);
      if (!mounted.current) return;
      setImportDocument(parsed);
      setPreview(dryRun);
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const imported = await sendJson<ImportResult>(`/question-banks/${bankId}/import`, "POST", importDocument);
      if (!mounted.current) return;
      setResult(imported);
      setPreview(null);
      setImportDocument(null);
      if (input.current) input.current.value = "";
      onImported();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const errors = (preview ?? result)?.errors ?? [];
  return (
    <div className="import-panel">
      <div className="field">
        <label htmlFor={inputId}>{t("authoring.import.file")}</label>
        <input
          ref={input}
          id={inputId}
          type="file"
          accept="application/json,.json"
          aria-describedby={hintId}
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void check(file);
          }}
        />
        <small id={hintId}>{t("authoring.import.hint", { format: EXPORT_FORMAT })}</small>
      </div>
      {busy && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {notice && <Alert tone="warning">{notice}</Alert>}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {preview && (
        <Alert tone="info">
          <p>{t("authoring.import.preview", { created: preview.created, errors: preview.errors.length })}</p>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void confirm()} disabled={busy || preview.created === 0}>
            {t("authoring.import.confirm", { count: preview.created })}
          </button>
        </Alert>
      )}
      {result && <Alert tone="success">{t("authoring.import.done", { count: result.created })}</Alert>}
      {errors.length > 0 && (
        <details className="import-errors" open={errors.length <= 5}>
          <summary>{t("authoring.import.errors", { count: errors.length })}</summary>
          <ul>
            {errors.map((item) => (
              <li key={item.index}>
                {t("authoring.import.errorItem", { number: item.index + 1 })}{" "}
                {t(`authoring.import.codes.${item.code}`, { defaultValue: item.message })}
                <ProblemList problems={item.problems} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
