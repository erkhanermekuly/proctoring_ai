import "../styles/authoring.css";
import "../styles/admin-panel.css";

import { useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert } from "../components/Alert";
import { EmptyState } from "../components/EmptyState";
import { Icon } from "../components/Icon";
import { ExamList } from "../components/authoring/exam/ExamList";
import { ExamWorkspace } from "../components/authoring/exam/ExamWorkspace";
import { useAsyncData } from "../hooks/useAsyncData";
import { useCan } from "../lib/currentUser";
import { request } from "../lib/exams/http";
import { describeError } from "../lib/errors";
import { useNavigation } from "../lib/navigation";
import { PERMISSIONS } from "../lib/permissions";
import type { ExamSummary } from "../lib/types";

type Filter = "ALL" | "DRAFT" | "PUBLISHED" | "ARCHIVED";
const FILTERS: Filter[] = ["ALL", "DRAFT", "PUBLISHED", "ARCHIVED"];

/**
 * Exam authoring (ТЗ §8): the list of exams, and one exam as four steps — basics and questions,
 * proctoring rules, participants (groups, students, staff), publication.
 */
export function ExamsAdminPage() {
  const { t } = useTranslation();
  const { params } = useNavigation();
  const exams = useAsyncData((signal) => request<ExamSummary[]>("/exams", { signal }), []);
  const [selectedId, setSelectedId] = useState<string | null>(params.examId ?? null);
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState<Filter>("ALL");
  // Комиссия (exams.oversee без exams.manage) видит экзамены только для просмотра.
  const canCreate = useCan(PERMISSIONS.examsManage);

  if (canCreate && creating) {
    return (
      <ExamWorkspace
        examId={null}
        onBack={() => setCreating(false)}
        onChanged={exams.reload}
        onCreated={(exam) => {
          setCreating(false);
          exams.reload();
          setSelectedId(exam.id);
        }}
      />
    );
  }
  if (selectedId) {
    return <ExamWorkspace key={selectedId} examId={selectedId} onBack={() => setSelectedId(null)} onChanged={exams.reload} />;
  }

  const all = exams.data ?? [];
  const count = (value: Filter) => (value === "ALL" ? all.length : all.filter((exam) => exam.status === value).length);
  const shown = filter === "ALL" ? all : all.filter((exam) => exam.status === filter);
  return (
    <div className="ap-exam">
      <header className="ap-page-head">
        <div className="ap-head-text">
          <h1>{t("examsAdmin.title")}</h1>
          <p>{t("authoring.exams.intro")}</p>
        </div>
        {canCreate && (
          <div className="page-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setCreating(true);
                setSelectedId(null);
              }}
            >
              <Icon name="plus" size={18} />
              {t("authoring.exams.create")}
            </button>
          </div>
        )}
      </header>
      <section className="ap-card table-card" aria-labelledby="exams-list-title">
        <div className="ap-card-head">
          <h2 className="ap-card-title" id="exams-list-title">
            {t("examsAdmin.list")}
          </h2>
          <div className="segmented tinted" role="group" aria-label={t("adminUi.examList.filter")}>
            {FILTERS.map((value) => (
              <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>
                {t(`adminUi.examList.status.${value}`)} · <span className="mono">{count(value)}</span>
              </button>
            ))}
          </div>
        </div>
        {exams.error !== null && <Alert tone="error">{describeError(exams.error, t)}</Alert>}
        {exams.loading && (
          <p className="muted" role="status">
            {t("common.loading")}
          </p>
        )}
        {exams.data && all.length === 0 && <EmptyState compact text={t("examsAdmin.none")} />}
        {exams.data && all.length > 0 && shown.length === 0 && <EmptyState compact text={t("adminUi.examList.noneInFilter")} />}
        {shown.length > 0 && <ExamList exams={shown} selectedId={selectedId} onSelect={setSelectedId} />}
      </section>
    </div>
  );
}
