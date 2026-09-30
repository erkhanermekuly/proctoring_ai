import "../styles/authoring.css";

import { useState } from "react";
import { useTranslation } from "react-i18next";

import { BankList } from "../components/authoring/BankList";
import { BankWorkspace } from "../components/authoring/BankWorkspace";
import { EmptyState } from "../components/EmptyState";
import { PageHeader } from "../components/PageHeader";
import { useAsyncData } from "../hooks/useAsyncData";
import { request } from "../lib/exams/http";
import type { QuestionBank } from "../lib/types/exams";

/** Question banks (ТЗ §8, §11): banks, questions of all ten types, images, import/export. */
export function QuestionBanksPage() {
  const { t } = useTranslation();
  const banks = useAsyncData((signal) => request<QuestionBank[]>("/question-banks", { signal }), []);
  const [bankId, setBankId] = useState<string | null>(null);
  const selected = banks.data?.find((bank) => bank.id === bankId) ?? banks.data?.[0] ?? null;

  return (
    <>
      <PageHeader eyebrow={t("authoring.banks.eyebrow")} title={t("authoring.banks.title")} intro={t("authoring.banks.intro")} />
      <div className="authoring-layout">
        <BankList
          banks={banks.data}
          loading={banks.loading}
          error={banks.error}
          selectedId={selected?.id ?? null}
          onSelect={setBankId}
          onCreated={(bank) => {
            setBankId(bank.id);
            banks.reload();
          }}
        />
        <div className="authoring-main">
          {selected ? (
            <BankWorkspace key={selected.id} bank={selected} onBankChanged={banks.reload} />
          ) : (
            !banks.loading && <EmptyState title={t("authoring.banks.emptyTitle")} text={t("authoring.banks.emptyText")} />
          )}
        </div>
      </div>
    </>
  );
}
