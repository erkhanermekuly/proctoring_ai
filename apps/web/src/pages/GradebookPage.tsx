import "../styles/authoring.css";
import "../styles/gradebook.css";

import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert } from "../components/Alert";
import { useMounted } from "../components/authoring/useMounted";
import { EmptyState } from "../components/EmptyState";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/PageHeader";
import { StatusBadge } from "../components/StatusBadge";
import { useAsyncData } from "../hooks/useAsyncData";
import { describeError } from "../lib/errors";
import { request, requestRaw, saveBlob } from "../lib/exams/http";
import { formatDate, formatDateTime, formatNumber } from "../lib/format";
import {
  cellKind,
  defaultGroupId,
  filterStudents,
  isUngrouped,
  percentOf,
  scoreBand,
  type Gradebook,
  type GradebookCell,
  type GradebookGroupItem,
  type GradebookGroupList,
} from "../lib/gradebook";

const GROUP_KEY = "proctoring.gradebook.group";

function rememberedGroup(): string {
  try {
    return sessionStorage.getItem(GROUP_KEY) ?? "";
  } catch {
    return "";
  }
}

function rememberGroup(id: string): void {
  try {
    sessionStorage.setItem(GROUP_KEY, id);
  } catch {
    /* приватный режим: выбор не запоминается */
  }
}

/**
 * «Журнал» (ТЗ §8): сводная таблица по группе — студенты × экзамены, которыми пользователь
 * управляет. Ячейка — лучшая завершённая попытка (выбирает сервер), средние — по студенту и по
 * экзамену; CSV — те же данные для ведомости.
 */
export function GradebookPage() {
  const { t, i18n } = useTranslation();
  const selectId = useId();
  const searchId = useId();
  const mounted = useMounted();
  const groups = useAsyncData((signal) => request<GradebookGroupList>("/gradebook/groups", { signal }), []);
  const [groupId, setGroupId] = useState(rememberedGroup);
  const [query, setQuery] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<unknown>(null);
  const items = useMemo(() => groups.data?.items ?? [], [groups.data]);
  // Выбранная группа должна быть в списке доступных; иначе — первая с результатами.
  const activeGroupId = defaultGroupId(items, groupId);
  const groupName = (item: Pick<GradebookGroupItem, "name" | "kind">) => (isUngrouped(item) ? t("gradebook.ungrouped") : item.name);
  useEffect(() => {
    if (activeGroupId && activeGroupId !== groupId) setGroupId(activeGroupId);
  }, [activeGroupId, groupId]);
  const book = useAsyncData(
    (signal) => request<Gradebook>(`/gradebook/groups/${activeGroupId}`, { signal }),
    [activeGroupId],
    activeGroupId !== "",
  );
  const data = book.data;
  const students = useMemo(() => filterStudents(data?.students ?? [], query), [data, query]);

  const choose = (id: string) => {
    setGroupId(id);
    rememberGroup(id);
    setQuery("");
  };

  const exportCsv = async () => {
    setExporting(true);
    setExportError(null);
    try {
      const response = await requestRaw(`/gradebook/groups/${activeGroupId}/export.csv`, { headers: { Accept: "text/csv" } });
      const blob = await response.blob();
      if (mounted.current) saveBlob(blob, `gradebook-${activeGroupId}.csv`);
    } catch (cause) {
      if (mounted.current) setExportError(cause);
    } finally {
      if (mounted.current) setExporting(false);
    }
  };

  const showTable = data !== null && data.exams.length > 0 && data.students.length > 0;

  return (
    <div className="gradebook-page">
      <PageHeader
        eyebrow={t("nav.groups.exams")}
        title={t("gradebook.title")}
        intro={t("gradebook.intro")}
        aside={
          <div className="page-actions">
            <button type="button" className="secondary" onClick={() => void book.reload()} disabled={!activeGroupId || book.loading}>
              <Icon name="refresh" size={18} />
              {t("common.refresh")}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void exportCsv()} disabled={!data || exporting}>
              <Icon name="download" size={18} />
              {exporting ? t("gradebook.exporting") : t("gradebook.export")}
            </button>
          </div>
        }
      />

      <div className="gradebook-toolbar">
        <div className="field inline">
          <label htmlFor={selectId}>{t("gradebook.group")}</label>
          <select id={selectId} value={activeGroupId} onChange={(event) => choose(event.target.value)} disabled={items.length === 0}>
            {items.length === 0 && <option value="">{t("gradebook.chooseGroup")}</option>}
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {groupName(item)}
                {item.code ? ` · ${item.code}` : ""} · {t("gradebook.groupMeta", { students: item.member_count, exams: item.exam_count })}
              </option>
            ))}
          </select>
        </div>
        <div className="field inline gradebook-search">
          <label htmlFor={searchId}>{t("gradebook.search")}</label>
          <input
            id={searchId}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            disabled={!showTable}
          />
        </div>
      </div>

      {groups.error !== null && <Alert tone="error">{describeError(groups.error, t)}</Alert>}
      {book.error !== null && <Alert tone="error">{describeError(book.error, t)}</Alert>}
      {exportError !== null && <Alert tone="error">{describeError(exportError, t)}</Alert>}

      <section className="content-card table-card gradebook-card" aria-busy={book.loading || undefined}>
        <div className="card-heading">
          <h3>{data ? groupName(data.group) : t("gradebook.title")}</h3>
          {data && <span className="count">{data.students.length}</span>}
        </div>
        {data && isUngrouped(data.group) && <p className="muted small-text">{t("gradebook.ungroupedHint")}</p>}
        {groups.data && items.length === 0 && <EmptyState text={t("gradebook.noGroups")} />}
        {(groups.loading || book.loading) && !data && (
          <p className="muted" role="status">
            {t("common.loading")}
          </p>
        )}
        {data && data.exams.length === 0 && <EmptyState compact text={t("gradebook.noExams")} />}
        {data && data.exams.length > 0 && data.students.length === 0 && <EmptyState compact text={t("gradebook.noStudents")} />}
        {data && showTable && (
          <div className="table-scroll gradebook-scroll">
            <table className="gradebook-table">
              <caption className="sr-only">{t("gradebook.caption", { group: groupName(data.group) })}</caption>
              <thead>
                <tr>
                  <th scope="col" className="gb-sticky">
                    {t("gradebook.student")}
                  </th>
                  {data.exams.map((exam) => (
                    <th scope="col" key={exam.id} className="gb-exam">
                      <span className="gb-exam-title">{exam.title}</span>
                      <small>
                        {formatDate(exam.starts_at, i18n.language)} · {t("gradebook.finishedOf", { finished: exam.finished, assigned: exam.assigned })}
                      </small>
                    </th>
                  ))}
                  <th scope="col" className="gb-average">
                    {t("gradebook.average")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {students.length === 0 && (
                  <tr>
                    <td colSpan={data.exams.length + 2}>
                      <EmptyState compact text={t("gradebook.noMatches")} />
                    </td>
                  </tr>
                )}
                {students.map((student) => (
                  <tr key={student.id}>
                    <th scope="row" className="gb-sticky">
                      <b>{student.full_name}</b>
                      <small>{student.email}</small>
                    </th>
                    {student.cells.map((cell) => (
                      <td key={cell.exam_id}>
                        <GradebookCellView cell={cell} />
                      </td>
                    ))}
                    <td className="gb-average">
                      <AverageCell fraction={student.average_fraction} />
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" className="gb-sticky">
                    {t("gradebook.columnAverage")}
                  </th>
                  {data.exams.map((exam) => (
                    <td key={exam.id} className="gb-average">
                      <AverageCell fraction={exam.average_fraction} />
                    </td>
                  ))}
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        {data && (
          <p className="muted small-text">
            {t("gradebook.generated", { time: formatDateTime(data.generated_at, i18n.language) })}
          </p>
        )}
      </section>
      <p className="muted small-text">{t("gradebook.legend")}</p>
      <p className="muted small-text">{t("gradebook.scopeHint")}</p>
    </div>
  );
}

function AverageCell({ fraction }: { fraction: number | null }) {
  const { t } = useTranslation();
  const percent = percentOf(fraction);
  if (percent === null) return <span className="gb-muted">{t("common.empty")}</span>;
  return <b className={`gb-percent gb-percent--${scoreBand(fraction)}`}>{percent}%</b>;
}

/** Содержимое ячейки: процент и балл лучшей попытки или состояние без балла. */
function GradebookCellView({ cell }: { cell: GradebookCell }) {
  const { t, i18n } = useTranslation();
  switch (cellKind(cell)) {
    case "notAssigned":
      return (
        <span className="gb-muted" title={t("gradebook.notAssigned")}>
          {t("common.empty")}
        </span>
      );
    case "notStarted":
      return <span className="gb-muted">{t("gradebook.notStarted")}</span>;
    case "progress":
      return <StatusBadge kind="session" value="IN_PROGRESS" />;
    case "terminated":
      return <StatusBadge kind="session" value="TERMINATED" />;
    case "pending":
      return <span className="gb-muted">{t("gradebook.pending")}</span>;
    default: {
      const earned = formatNumber(cell.score_earned ?? 0, i18n.language);
      const possible = formatNumber(cell.score_possible ?? 0, i18n.language);
      return (
        <div className={`gb-score gb-score--${scoreBand(cell.fraction)}`}>
          <b>{percentOf(cell.fraction)}%</b>
          <small>
            {earned} / {possible}
          </small>
          {cell.grading_status === "PENDING_MANUAL" && <small className="gb-flag">{t("gradebook.pending")}</small>}
          {cell.state === "TERMINATED" && <small className="gb-flag">{t("gradebook.terminated")}</small>}
          {cell.attempts > 1 && <small>{t("gradebook.attempt", { number: cell.attempt_number ?? cell.attempts })}</small>}
        </div>
      );
    }
  }
}
