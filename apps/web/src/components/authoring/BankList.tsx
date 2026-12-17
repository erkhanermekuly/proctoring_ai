import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";

import { sendJson } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import type { QuestionBank } from "../../lib/types/exams";
import { Alert } from "../Alert";
import { EmptyState } from "../EmptyState";
import { useMounted } from "./useMounted";

interface BankListProps {
  banks: QuestionBank[] | null;
  loading: boolean;
  error: unknown;
  selectedId: string | null;
  onSelect: (bankId: string) => void;
  onCreated: (bank: QuestionBank) => void;
}

/** The author's banks (oversight roles see all) and a form for a new bank. */
export function BankList({ banks, loading, error, selectedId, onSelect, onCreated }: BankListProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const nameId = useId();
  const mounted = useMounted();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState<unknown>(null);

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setCreateError(null);
    try {
      const bank = await sendJson<QuestionBank>("/question-banks", "POST", { name: name.trim() });
      if (!mounted.current) return;
      setName("");
      onCreated(bank);
    } catch (cause) {
      if (mounted.current) setCreateError(cause);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="content-card bank-list" aria-labelledby={headingId}>
      <h2 id={headingId}>{t("authoring.banks.list")}</h2>
      {error !== null && error !== undefined && <Alert tone="error">{describeError(error, t)}</Alert>}
      {loading && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {banks && banks.length === 0 && <EmptyState compact text={t("authoring.banks.none")} />}
      {banks && banks.length > 0 && (
        <ul className="bank-items">
          {banks.map((bank) => {
            const selected = bank.id === selectedId;
            return (
              <li key={bank.id}>
                <button
                  type="button"
                  className={`bank-item${selected ? " selected" : ""}`}
                  aria-current={selected ? "true" : undefined}
                  onClick={() => onSelect(bank.id)}
                >
                  <span className="bank-marker" aria-hidden="true">
                    {selected ? "▸" : ""}
                  </span>
                  <span>
                    <b>{bank.name}</b>
                    <small>{t("authoring.banks.questionCount", { count: bank.question_count ?? 0 })}</small>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <form className="stack-form" onSubmit={(event) => void create(event)}>
        <div className="field">
          <label htmlFor={nameId}>{t("authoring.banks.newName")}</label>
          <input id={nameId} value={name} minLength={2} maxLength={255} required onChange={(event) => setName(event.target.value)} autoComplete="off" />
        </div>
        {createError !== null && <Alert tone="error">{describeError(createError, t)}</Alert>}
        <button type="submit" className="secondary" disabled={busy || name.trim().length < 2}>
          {busy ? t("common.loading") : t("authoring.banks.create")}
        </button>
      </form>
    </section>
  );
}
