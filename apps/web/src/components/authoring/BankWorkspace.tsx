import { useState } from "react";
import { useTranslation } from "react-i18next";

import { useAsyncData } from "../../hooks/useAsyncData";
import { requestRaw, sendJson } from "../../lib/exams/http";
import { describeError } from "../../lib/errors";
import type { AuthoringQuestion, QuestionBank } from "../../lib/types/exams";
import { Alert } from "../Alert";
import { ConfirmDialog } from "../ConfirmDialog";
import { EmptyState } from "../EmptyState";
import { BankHeader } from "./BankHeader";
import { QuestionEditor } from "./QuestionEditor";
import { QuestionFilters, type QuestionFilterValues } from "./QuestionFilters";
import { QuestionTable } from "./QuestionTable";
import { useMounted } from "./useMounted";

const PAGE_SIZE = 100;
const EMPTY_FILTERS: QuestionFilterValues = { q: "", type: "", tag: "", includeInactive: false };

interface BankWorkspaceProps {
  bank: QuestionBank;
  onBankChanged: () => void;
}

interface Editing {
  question: AuthoringQuestion | null;
  /** Remount key: a new editor instance per opened question. */
  key: string;
}

/** Questions of one bank: filters, list, editor, import/export. */
export function BankWorkspace({ bank, onBankChanged }: BankWorkspaceProps) {
  const { t } = useTranslation();
  const mounted = useMounted();
  const [filters, setFilters] = useState<QuestionFilterValues>(EMPTY_FILTERS);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<AuthoringQuestion | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);

  const questions = useAsyncData(
    async (signal) => {
      const params = new URLSearchParams({ limit: String(limit), offset: "0" });
      if (filters.q) params.set("q", filters.q);
      if (filters.type) params.set("type", filters.type);
      if (filters.tag) params.set("tag", filters.tag);
      if (filters.includeInactive) params.set("include_inactive", "true");
      const response = await requestRaw(`/question-banks/${bank.id}/questions?${params.toString()}`, {
        signal,
        headers: { Accept: "application/json" },
      });
      const items = (await response.json()) as AuthoringQuestion[];
      return { items, total: Number(response.headers.get("X-Total-Count") ?? items.length) };
    },
    [bank.id, filters, limit],
  );

  const open = (question: AuthoringQuestion | null) => setEditing({ question, key: question?.id ?? `new-${Date.now()}` });
  const refresh = () => {
    questions.reload();
    onBankChanged();
  };

  const act = async (question: AuthoringQuestion, action: () => Promise<unknown>) => {
    setBusyId(question.id);
    setActionError(null);
    try {
      await action();
      if (mounted.current) refresh();
    } catch (cause) {
      if (mounted.current) setActionError(cause);
    } finally {
      if (mounted.current) setBusyId(null);
    }
  };

  const duplicate = (question: AuthoringQuestion) =>
    act(question, async () => {
      const copy = await sendJson<AuthoringQuestion>(`/questions/${question.id}/duplicate`, "POST");
      if (mounted.current) open(copy);
    });

  const list = questions.data?.items ?? [];
  const total = questions.data?.total ?? 0;
  return (
    <div className="bank-workspace">
      <BankHeader key={`${bank.id}-${bank.name}`} bank={bank} onChanged={onBankChanged} onImported={refresh} />
      {editing ? (
        <QuestionEditor
          key={editing.key}
          bankId={bank.id}
          question={editing.question}
          onSaved={() => refresh()}
          onOpen={(question) => {
            refresh();
            open(question);
          }}
          onClose={() => setEditing(null)}
        />
      ) : (
        <section className="content-card table-card">
          <div className="card-heading">
            <div>
              <h2>{t("authoring.questions.title")}</h2>
              <p className="muted">{t("authoring.questions.shown", { shown: list.length, total })}</p>
            </div>
            <button type="button" className="btn btn-primary" onClick={() => open(null)}>
              {t("authoring.questions.create")}
            </button>
          </div>
          <QuestionFilters value={filters} onChange={setFilters} />
          {questions.error !== null && <Alert tone="error">{describeError(questions.error, t)}</Alert>}
          {actionError !== null && <Alert tone="error">{describeError(actionError, t)}</Alert>}
          {questions.loading && (
            <p className="muted" role="status">
              {t("common.loading")}
            </p>
          )}
          {!questions.loading && list.length === 0 && questions.error === null && (
            <EmptyState compact text={t("authoring.questions.none")} />
          )}
          {list.length > 0 && (
            <QuestionTable
              questions={list}
              selectedId={null}
              busyId={busyId}
              onEdit={open}
              onDuplicate={(question) => void duplicate(question)}
              onDelete={setDeleting}
              onRestore={(question) => void act(question, () => sendJson(`/questions/${question.id}/restore`, "POST"))}
            />
          )}
          {list.length < total && (
            <button type="button" className="secondary" onClick={() => setLimit((value) => value + PAGE_SIZE)} disabled={questions.loading}>
              {t("authoring.questions.more")}
            </button>
          )}
        </section>
      )}
      <ConfirmDialog
        open={deleting !== null}
        title={t("authoring.questions.deleteTitle")}
        confirmLabel={t("authoring.questions.delete")}
        danger
        busy={busyId !== null}
        onConfirm={() => {
          const target = deleting;
          setDeleting(null);
          if (target) void act(target, () => sendJson(`/questions/${target.id}`, "DELETE"));
        }}
        onCancel={() => setDeleting(null)}
      >
        <p>{t("authoring.questions.deleteText")}</p>
      </ConfirmDialog>
    </div>
  );
}
