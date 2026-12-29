import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../api";
import { Alert } from "../components/Alert";
import { EmptyState } from "../components/EmptyState";
import { Icon } from "../components/Icon";
import { GroupSection } from "../components/monitoring/live/GroupSection";
import { LiveHeader } from "../components/monitoring/live/LiveHeader";
import { LiveKpis } from "../components/monitoring/live/LiveKpis";
import { LiveWall } from "../components/monitoring/live/LiveWall";
import {
  LIVE_FILTERS,
  computeKpis,
  examGroupNames,
  filterCounts,
  groupRows,
  matchesFilter,
  matchesSearch,
  sortRows,
  isActive,
  type LiveFilter,
  type LiveRow,
} from "../components/monitoring/live/liveModel";
import { DocumentRecheck } from "../components/monitoring/DocumentRecheck";
import { InPersonIdentity } from "../components/monitoring/InPersonIdentity";
import { fetchExamSessions } from "../components/monitoring/monitoringApi";
import { distinctModes, modeLabel } from "../components/monitoring/proctoringMode";
import { SessionsTable } from "../components/monitoring/SessionsTable";
import { StaffFaceReference } from "../components/monitoring/StaffFaceReference";
import { usePolling } from "../components/monitoring/usePolling";
import { useAsyncData } from "../hooks/useAsyncData";
import { intlLocale } from "../i18n";
import { useCan, useCurrentUser } from "../lib/currentUser";
import { describeError } from "../lib/errors";
import { useNavigation } from "../lib/navigation";
import type { ExamSummary } from "../lib/types";
import { serverNow } from "../proctoring/clock";
import { requestSignal } from "../proctoring/net";
import "../styles/proctoring.css";
import "../styles/live.css";

// Живой режим: список участников обновляется каждые 5 с (инциденты и риск сервер считает
// сразу при приёме событий, а триггерные события студент шлёт немедленно).
const SESSIONS_REFRESH_MS = 5_000;
const VIEW_KEY = "proctoring.monitoring.view";
type MonitorView = "wall" | "list";

function storedView(): MonitorView {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "wall";
  } catch {
    return "wall";
  }
}
const NO_GROUP_KEY = "__none__";

interface ExamRows {
  examId: string;
  items: LiveRow[];
  total: number;
}

export function Monitoring() {
  const { t, i18n } = useTranslation();
  const { params, navigate } = useNavigation();
  // Экзамен всегда выбирает сам проктор (список или плашки «Идут сейчас»): без запомненного
  // и автоматически открытого экзамена, чтобы не гадать, чей это мониторинг. Исключение —
  // переход из другого раздела по ссылке с конкретным экзаменом.
  const [examId, setExamId] = useState(() => params.examId ?? "");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<LiveFilter>("all");
  const [problemsFirst, setProblemsFirst] = useState(true);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  // Видеостена — основной режим мониторинга: живая камера (и экран) каждого студента.
  const [view, setView] = useState<MonitorView>(storedView);
  const chooseView = (next: MonitorView) => {
    setView(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      /* личная настройка этого браузера */
    }
  };
  const liveConfig = useAsyncData((signal) => api<{ enabled: boolean }>("/live/config", { signal: requestSignal(undefined, signal) }), []);
  const liveEnabled = liveConfig.data?.enabled !== false;
  const canConfirmIdentity = useCan("identity.review");
  const canRegisterFace = useCan("identity.enroll");
  const locale = i18n.language;
  const timeFormat = useMemo(() => new Intl.DateTimeFormat(intlLocale(locale), { hour: "2-digit", minute: "2-digit" }), [locale]);

  const exams = useAsyncData((signal) => api<ExamSummary[]>("/exams", { signal: requestSignal(undefined, signal) }), []);
  const sessions = useAsyncData<ExamRows>(
    async (signal) => ({ examId, ...(await fetchExamSessions(examId, "risk", signal)) }) as ExamRows,
    [examId],
    examId !== "",
  );
  const { reload: reloadSessions } = sessions;
  // B16: список участников обновляется по таймеру; выбранная сессия — ещё и по WebSocket.
  usePolling(reloadSessions, SESSIONS_REFRESH_MS, examId !== "");

  const chooseExam = useCallback((id: string) => {
    setExamId(id);
    setSearch("");
    setFilter("all");
  }, []);

  // Переход из другого раздела с конкретным экзаменом («Мониторинг» по ссылке).
  useEffect(() => {
    if (params.examId) chooseExam(params.examId);
  }, [params.examId, chooseExam]);

  const rows = useMemo(() => (sessions.data && sessions.data.examId === examId ? sessions.data.items : []), [sessions.data, examId]);
  const loaded = sessions.data !== null && sessions.data.examId === examId;
  const totalSessions = loaded ? sessions.data?.total ?? 0 : 0;
  const user = useCurrentUser();
  const allExams = exams.data ?? [];
  const scopedIds = import.meta.env.VITE_DEV_MONITOR_EXAM_IDS;
  const scopedUser = import.meta.env.VITE_DEV_INSTANCE === "true" && user?.id === import.meta.env.VITE_DEV_MONITOR_USER_ID;
  const examList = scopedUser && scopedIds
    ? allExams.filter((item) => scopedIds.split(",").includes(item.id))
    : allExams;
  const exam = allExams.find((item) => item.id === examId) ?? null;
  const kpis = useMemo(() => (loaded ? computeKpis(rows) : null), [loaded, rows]);
  const counts = useMemo(() => filterCounts(rows), [rows]);
  const groupNames = useMemo(() => examGroupNames(rows, locale), [rows, locale]);
  const modes = distinctModes(rows);
  const modeSummary = modes.length > 0 ? t("monitoring.mode.summary", { modes: modes.map((mode) => modeLabel(t, mode)).join(", ") }) : null;
  const visibleRows = useMemo(
    () => sortRows(rows.filter((row) => matchesFilter(row, filter) && matchesSearch(row, search)), problemsFirst, locale),
    [rows, filter, search, problemsFirst, locale],
  );
  const groups = useMemo(() => groupRows(visibleRows, locale), [visibleRows, locale]);

  const groupKey = (id: string | null) => id ?? NO_GROUP_KEY;
  const toggleGroup = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // Строка таблицы ведёт сразу на экран «Разбор сессий» этой попытки.
  const openReview = useCallback((sessionId: string) => navigate("review", { sessionId, examId }), [navigate, examId]);

  const showWall = view === "wall" && liveEnabled;
  const liveNow = rows.filter(isActive).length;
  const renderGroupBody = (groupRowsList: LiveRow[], startIndex: number) =>
    showWall ? (
      <LiveWall rows={groupRowsList} startIndex={startIndex} serverNow={serverNow()} onReview={openReview} />
    ) : (
    <div className="table-card">
      <SessionsTable
        sessions={groupRowsList}
        onOpen={openReview}
        serverNow={serverNow()}
        showMode={modes.length > 1}
      />
    </div>
  );

  return (
    <div className="live-page">
      <LiveHeader
        exam={exam}
        exams={examList}
        examsLoading={exams.loading}
        examId={examId}
        onChooseExam={chooseExam}
        groupNames={groupNames}
        modeSummary={modeSummary}
        search={search}
        onSearch={setSearch}
        timeFormat={timeFormat}
      />
      {exams.error !== null && <Alert tone="error">{describeError(exams.error, t)}</Alert>}
      {!exams.loading && exams.error === null && examList.length === 0 && <EmptyState compact text={t("monitoring.noExams")} />}

      {!examId ? (
        <section className="live-pick" aria-labelledby="live-pick-title">
          <Icon name="exams" size={28} className="live-pick-icon" />
          <h2 id="live-pick-title">{t("live.pickTitle")}</h2>
          <p>{t("live.pickExam")}</p>
        </section>
      ) : (
        <>
          <LiveKpis kpis={kpis} loading={sessions.loading} />
          <div className="live-layout">
            <section className="live-main" aria-labelledby="live-students-title">
              <h2 id="live-students-title" className="sr-only">
                {t("monitoring.sessions")}
              </h2>
              <div className="live-toolbar">
                <div className="segmented" role="group" aria-label={t("live.filter.label")}>
                  {LIVE_FILTERS.map((item) => (
                    <button key={item} type="button" aria-pressed={filter === item} onClick={() => setFilter(item)}>
                      {t(`live.filter.${item}`, { count: counts[item] })}
                    </button>
                  ))}
                </div>
                <div className="segmented live-view-switch" role="group" aria-label={t("live.wall.viewLabel")}>
                  <button type="button" aria-pressed={view === "wall"} onClick={() => chooseView("wall")} disabled={!liveEnabled}>
                    <Icon name="camera" size={16} />
                    {t("live.wall.viewWall")}
                  </button>
                  <button type="button" aria-pressed={view === "list"} onClick={() => chooseView("list")}>
                    <Icon name="questions" size={16} />
                    {t("live.wall.viewList")}
                  </button>
                </div>
                <button type="button" className="secondary live-sort" aria-pressed={problemsFirst} onClick={() => setProblemsFirst((value) => !value)}>
                  <Icon name="sort" size={18} />
                  {t("live.problemsFirst")}
                </button>
              </div>
              <div className="live-toolbar live-subbar">
                <p className="muted small-text">
                  {t("live.autoRefresh", { seconds: SESSIONS_REFRESH_MS / 1000 })}
                  <button type="button" className="link" onClick={reloadSessions} disabled={sessions.loading}>
                    {t("live.refresh")}
                  </button>
                </p>
              </div>
              {showWall && loaded && (
                <p className="muted small-text wall-note" role="note">
                  <Icon name="eye" size={16} />
                  {t("live.wall.note", { count: liveNow })}
                </p>
              )}
              {!liveEnabled && <Alert tone="info">{t("live.wall.disabled")}</Alert>}
              {sessions.error !== null && <Alert tone="error">{describeError(sessions.error, t)}</Alert>}
              {canRegisterFace && <StaffFaceReference sessions={rows} />}
              {canConfirmIdentity && <DocumentRecheck sessions={rows} onChanged={reloadSessions} />}
              {canConfirmIdentity && <InPersonIdentity sessions={rows} onChanged={reloadSessions} />}
              {totalSessions > rows.length && (
                <p className="muted" role="note">
                  {t("monitoring.partialList", { shown: rows.length, total: totalSessions })}
                </p>
              )}
              {!loaded && sessions.loading && (
                <div className="content-card live-table-skeleton" aria-busy="true">
                  {Array.from({ length: 6 }, (_, index) => (
                    <span key={index} className="skeleton live-skeleton-row" />
                  ))}
                </div>
              )}
              {loaded && rows.length === 0 && <EmptyState text={t("live.noSessions")} />}
              {loaded && rows.length > 0 && visibleRows.length === 0 && (
                <EmptyState compact text={search.trim() ? t("live.noMatches", { query: search.trim() }) : t("live.noneInFilter")} />
              )}
              {groups.map((group, groupIndex) => {
                const key = groupKey(group.id);
                const startIndex = groups.slice(0, groupIndex).reduce((sum, item) => sum + item.rows.length, 0);
                return (
                  <GroupSection key={key} group={group} expanded={!collapsed.has(key)} onToggle={() => toggleGroup(key)}>
                    {renderGroupBody(group.rows, startIndex)}
                  </GroupSection>
                );
              })}
            </section>

          </div>
        </>
      )}
    </div>
  );
}
