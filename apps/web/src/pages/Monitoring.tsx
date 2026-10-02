import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../api";
import { Alert } from "../components/Alert";
import { EmptyState } from "../components/EmptyState";
import { Icon } from "../components/Icon";
import { GroupSection } from "../components/monitoring/live/GroupSection";
import { LiveHeader } from "../components/monitoring/live/LiveHeader";
import { LiveKpis } from "../components/monitoring/live/LiveKpis";
import {
  LIVE_FILTERS,
  computeKpis,
  examGroupNames,
  filterCounts,
  groupRows,
  isActive,
  matchesFilter,
  matchesSearch,
  sortRows,
  type LiveFilter,
  type LiveRow,
} from "../components/monitoring/live/liveModel";
import { fetchExamSessions } from "../components/monitoring/monitoringApi";
import { distinctModes, modeLabel, type MonitorSession } from "../components/monitoring/proctoringMode";
import { SessionPanel, type PanelFocusRequest } from "../components/monitoring/SessionPanel";
import { SessionsTable } from "../components/monitoring/SessionsTable";
import { usePolling } from "../components/monitoring/usePolling";
import { useAsyncData } from "../hooks/useAsyncData";
import { intlLocale } from "../i18n";
import { useCan } from "../lib/currentUser";
import { describeError } from "../lib/errors";
import { useNavigation } from "../lib/navigation";
import { PERMISSIONS } from "../lib/permissions";
import type { ExamSummary } from "../lib/types";
import { serverNow } from "../proctoring/clock";
import { requestSignal } from "../proctoring/net";
import "../styles/proctoring.css";
import "../styles/live.css";

const SESSIONS_REFRESH_MS = 15_000;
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
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState<PanelFocusRequest | null>(null);
  const [panelNonce, setPanelNonce] = useState(0);
  const sideRef = useRef<HTMLElement>(null);
  const canControl = useCan(PERMISSIONS.proctoringControl);
  const canReviewIdentity = useCan(PERMISSIONS.identityReview);
  const locale = i18n.language;
  const timeFormat = useMemo(() => new Intl.DateTimeFormat(intlLocale(locale), { hour: "2-digit", minute: "2-digit" }), [locale]);

  const exams = useAsyncData((signal) => api<ExamSummary[]>("/exams", { signal: requestSignal(undefined, signal) }), []);
  const sessions = useAsyncData<ExamRows>(
    async (signal) => ({ examId, ...(await fetchExamSessions(examId, "risk", signal)) }) as ExamRows,
    [examId],
    examId !== "",
  );
  const { reload: reloadSessions, setData: setSessions } = sessions;
  // B16: список участников обновляется по таймеру; выбранная сессия — ещё и по WebSocket.
  usePolling(reloadSessions, SESSIONS_REFRESH_MS, examId !== "");

  const chooseExam = useCallback((id: string) => {
    setExamId(id);
    setSelectedSessionId(null);
    setPanelOpen(false);
    setSearch("");
    setFilter("all");
  }, []);

  // Переход из другого раздела с конкретным экзаменом («Мониторинг» по ссылке).
  useEffect(() => {
    if (params.examId) chooseExam(params.examId);
  }, [params.examId, chooseExam]);

  const onIncidentsChanged = useCallback(() => {
    reloadSessions();
  }, [reloadSessions]);

  const onSessionPatch = useCallback(
    (sessionId: string, patch: Partial<MonitorSession>) => {
      setSessions((current) =>
        current ? { ...current, items: current.items.map((item) => (item.id === sessionId ? { ...item, ...patch } : item)) } : current,
      );
      if (patch.status) reloadSessions();
    },
    [setSessions, reloadSessions],
  );

  const rows = useMemo(() => (sessions.data && sessions.data.examId === examId ? sessions.data.items : []), [sessions.data, examId]);
  const loaded = sessions.data !== null && sessions.data.examId === examId;
  const totalSessions = loaded ? sessions.data?.total ?? 0 : 0;
  const examList = exams.data ?? [];
  const exam = examList.find((item) => item.id === examId) ?? null;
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
  const selectedSession = rows.find((item) => item.id === selectedSessionId) ?? null;

  const groupKey = (id: string | null) => id ?? NO_GROUP_KEY;
  const toggleGroup = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const openPanel = useCallback((sessionId: string, target: PanelFocusRequest["target"] | null) => {
    setSelectedSessionId(sessionId);
    setPanelOpen(true);
    setFocusRequest(target ? { sessionId, target, nonce: Date.now() } : null);
    if (!target) setPanelNonce((value) => value + 1);
  }, []);

  const openReview = useCallback((sessionId: string) => navigate("review", { sessionId, examId }), [navigate, examId]);

  // «Панель сессии» открыта: фокус переходит в панель, чтобы клавиатура попала к её действиям.
  useEffect(() => {
    if (panelNonce > 0) sideRef.current?.focus({ preventScroll: true });
  }, [panelNonce]);

  const closePanel = () => {
    setPanelOpen(false);
    setFocusRequest(null);
    // Фокус — обратно на кнопку «Открыть» той строки таблицы, из которой открыли панель.
    if (selectedSessionId) document.querySelector<HTMLButtonElement>(`button[data-session-id="${CSS.escape(selectedSessionId)}"]`)?.focus();
  };

  const liveNow = rows.some(isActive);

  const renderGroupBody = (groupRowsList: LiveRow[]) => (
    <div className="table-card">
      <SessionsTable
        sessions={groupRowsList}
        selectedId={selectedSessionId}
        onSelect={(id) => openPanel(id, null)}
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
        live={liveNow}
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
          <div className={`live-layout${panelOpen && selectedSession ? " with-panel" : ""}`}>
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
              {sessions.error !== null && <Alert tone="error">{describeError(sessions.error, t)}</Alert>}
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
              {groups.map((group) => {
                const key = groupKey(group.id);
                return (
                  <GroupSection key={key} group={group} expanded={!collapsed.has(key)} onToggle={() => toggleGroup(key)}>
                    {renderGroupBody(group.rows)}
                  </GroupSection>
                );
              })}
            </section>

            {panelOpen && selectedSession && (
              <div className="live-side-column">
                <aside className="live-side" aria-label={t("live.actions.details")} ref={sideRef} tabIndex={-1}>
                  <div className="live-side-bar">
                    <button type="button" className="text-button small" onClick={closePanel}>
                      <Icon name="chevronLeft" size={16} />
                      {t("live.side.back")}
                    </button>
                    <button type="button" className="tonal small" onClick={() => openReview(selectedSession.id)}>
                      {t("live.side.review")}
                      <Icon name="chevronRight" size={16} />
                    </button>
                  </div>
                  <SessionPanel
                    key={selectedSession.id}
                    session={selectedSession}
                    canReviewIdentity={canReviewIdentity}
                    canControl={canControl}
                    onIncidentsChanged={onIncidentsChanged}
                    onSessionPatch={onSessionPatch}
                    focusRequest={focusRequest}
                  />
                </aside>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
