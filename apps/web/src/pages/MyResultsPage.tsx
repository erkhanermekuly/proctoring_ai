import "../styles/authoring.css";
import "../styles/grading.css";

import { useTranslation } from "react-i18next";

import { Alert } from "../components/Alert";
import { EmptyState } from "../components/EmptyState";
import { PageHeader } from "../components/PageHeader";
import { ResultCard } from "../components/results/ResultCard";
import { useAsyncData } from "../hooks/useAsyncData";
import { request } from "../lib/exams/http";
import { describeError } from "../lib/errors";
import type { MyResult } from "../lib/types/exams";

/** The student's attempts and results "according to the teacher's policy" (ТЗ §7), appeals. */
export function MyResultsPage() {
  const { t } = useTranslation();
  const results = useAsyncData((signal) => request<MyResult[]>("/me/results", { signal }), []);
  return (
    <>
      <PageHeader
        eyebrow={t("results.eyebrow")}
        title={t("results.title")}
        intro={t("results.intro")}
        aside={
          <button type="button" className="secondary" onClick={results.reload} disabled={results.loading}>
            {t("common.refresh")}
          </button>
        }
      />
      {results.error !== null && <Alert tone="error">{describeError(results.error, t)}</Alert>}
      {results.loading && !results.data && (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      )}
      {results.data && results.data.length === 0 && <EmptyState title={t("results.noneTitle")} text={t("results.none")} />}
      {results.data && results.data.length > 0 && (
        <div className="result-list">
          {results.data.map((result) => (
            <ResultCard key={result.session_id} result={result} />
          ))}
        </div>
      )}
      <p className="principle-inline">{t("results.privacy")}</p>
    </>
  );
}
