import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { requestRaw, saveBlob, sendJson } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import type { QuestionBank } from "../../lib/types/exams";
import { Alert } from "../Alert";
import { Icon } from "../Icon";
import { AiGenerationPanel } from "./AiGenerationPanel";
import { ImportPanel } from "./ImportPanel";
import { useMounted } from "./useMounted";

interface BankHeaderProps {
  bank: QuestionBank;
  onChanged: () => void;
  onImported: () => void;
}

function fileName(bank: QuestionBank): string {
  const safe = bank.name.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "") || bank.id;
  return `questions-${safe}.json`;
}

/** Bank title with AI generation, rename, JSON export and import. */
export function BankHeader({ bank, onChanged, onImported }: BankHeaderProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const nameId = useId();
  const descriptionId = useId();
  const mounted = useMounted();
  const [editing, setEditing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [name, setName] = useState(bank.name);
  const [description, setDescription] = useState(bank.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const rename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await sendJson(`/question-banks/${bank.id}`, "PATCH", { name: name.trim(), description: description.trim() || null });
      if (!mounted.current) return;
      setEditing(false);
      onChanged();
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const exportBank = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await requestRaw(`/question-banks/${bank.id}/export`, { headers: { Accept: "application/json" } });
      const blob = await response.blob();
      if (mounted.current) saveBlob(blob, fileName(bank));
    } catch (cause) {
      if (mounted.current) setError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="content-card bank-header" aria-labelledby={headingId}>
      <div className="card-heading">
        <div>
          <h2 id={headingId}>{bank.name}</h2>
          {bank.description && <p className="muted">{bank.description}</p>}
        </div>
        <div className="button-row">
          <button type="button" className="btn btn-primary btn-sm" aria-expanded={generating} onClick={() => setGenerating((value) => !value)}>
            <Icon name="sparkle" size={16} />
            {t("authoring.ai.open")}
          </button>
          <button type="button" className="secondary small" aria-expanded={editing} onClick={() => setEditing((value) => !value)}>
            {t("authoring.banks.rename")}
          </button>
          <button type="button" className="secondary small" onClick={() => void exportBank()} disabled={busy}>
            {t("authoring.banks.export")}
          </button>
          <button type="button" className="secondary small" aria-expanded={importing} onClick={() => setImporting((value) => !value)}>
            {t("authoring.banks.import")}
          </button>
        </div>
      </div>
      {editing && (
        <form className="field-grid two" onSubmit={(event) => void rename(event)}>
          <div className="field">
            <label htmlFor={nameId}>{t("authoring.banks.name")}</label>
            <input id={nameId} value={name} minLength={2} maxLength={255} required onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="field">
            <label htmlFor={descriptionId}>{t("authoring.banks.description")}</label>
            <input id={descriptionId} value={description} maxLength={4000} onChange={(event) => setDescription(event.target.value)} />
          </div>
          <div className="button-row">
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy || name.trim().length < 2}>
              {t("common.save")}
            </button>
            <button type="button" className="secondary small" onClick={() => setEditing(false)}>
              {t("common.cancel")}
            </button>
          </div>
        </form>
      )}
      {error !== null && <Alert tone="error">{describeError(error, t)}</Alert>}
      {generating && <AiGenerationPanel bankId={bank.id} bankName={bank.name} onProgress={onImported} />}
      {importing && (
        <ImportPanel
          bankId={bank.id}
          onImported={() => {
            onImported();
          }}
        />
      )}
    </section>
  );
}
