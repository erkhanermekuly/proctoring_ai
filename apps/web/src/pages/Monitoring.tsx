import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../api";
import { Alert } from "../components/Alert";
import { EmptyState } from "../components/EmptyState";
import { Icon } from "../components/Icon";
import { EventFeed } from "../components/monitoring/live/EventFeed";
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
import { scrollBehavior } from "../components/monitoring/live/scroll";
import { StudentTile, type TileAction } from "../components/monitoring/live/StudentTile";
import { LiveOverview } from "../components/monitoring/LiveOverview";
import { fetchExamSessions } from "../components/monitoring/monitoringApi";
import { awaitingRecordedReview, distinctModes, modeLabel, type MonitorSession } from "../components/monitoring/proctoringMode";
import { SessionPanel, type PanelFocusRequest } from "../components/monitoring/SessionPanel";
import { SessionsTable } from "../components/monitoring/SessionsTable";
import { usePolling } from "../components/monitoring/usePolling";
import { useAsyncData } from "../hooks/useAsyncData";
import { intlLocale } from "../i18n";
import { useCan, useCurrentUser } from "../lib/currentUser";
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
type ViewMode = "tiles" | "table";

function storageKey(userId: string): string {
  return `proctoring.monitoring.exam.${userId}`;
}

function readStorage(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* optional convenience */
  }
}

const VIEW_KEY = "proctoring.monitoring.view";

interface ExamRows {
  examId: string;
  items: LiveRow[];
  total: number;
}

export function Monitoring() {
  const { t, i18n } = useTranslation();
  const userId = useCurrentUser()?.id ?? "";
  const { params, navigate } = useNavigation();
  const [examId, setExamId] = useState(() => params.examId ?? readStorage(storageKey(userId)));
  // Экзамен не запомнен: один раз открыть первый идущий (не мешая потом очистить выбор).
  const [autoOpen, setAutoOpen] = useState(() => !examId);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<LiveFilter>("all");
  const [problemsFirst, setProblemsFirst] = useState(true);
  const [view, setView] = useState<ViewMode>(() => (readStorage(VIEW_KEY) === "table" ? "table" : "tiles"));
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState<PanelFocusRequest | null>(null);
  const [panelNonce, setPanelNonce] = useState(0);
  const [feedVersion, setFeedVersion] = useState(0);
  const [scrollTarget, setScrollTarget] = useState<{ id: string; nonce: number } | null>(null);
  const tileRefs = useRef(new Map<string, HTMLButtonElement>());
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

  const chooseExam = useCallback(
    (id: string) => {
      setExamId(id);
      setAutoOpen(false);
      setSelectedSessionId(null);
      setPanelOpen(false);
      setSearch("");
      setFilter("all");
      writeStorage(storageKey(userId), id);
    },
    [userId],
  );

  // Переход из другого раздела с конкретным экзаменом («Мониторинг» по ссылке).
  useEffect(() => {
    if (params.examId) chooseExam(params.examId);
  }, [params.examId, chooseExam]);

  const onIncidentsChanged = useCallback(() => {
    setFeedVersion((value) => value + 1);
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

  const chooseView = (next: ViewMode) => {
    setView(next);
    writeStorage(VIEW_KEY, next);
  };

  const openPanel = useCallback((sessionId: string, target: PanelFocusRequest["target"] | null) => {
    setSelectedSessionId(sessionId);
    setPanelOpen(true);
    setFocusRequest(target ? { sessionId, target, nonce: Date.now() } : null);
    if (!target) setPanelNonce((value) => value + 1);
  }, []);

  const onTileAction = useCallback(
    (sessionId: string, action: TileAction) => openPanel(sessionId, action === "details" ? null : action),
    [openPanel],
  );

  const openReview = useCallback((sessionId: string) => navigate("review", { sessionId, examId }), [navigate, examId]);

  // Выбор из ленты: студент должен стать видимым (фильтр, поиск, свёрнутая группа), затем
  // плитка прокручивается в поле зрения и получает фокус.
  const selectFromFeed = (sessionId: string) => {
    const row = rows.find((item) => item.id === sessionId);
    if (!row) return;
    if (!matchesFilter(row, filter)) setFilter("all");
    if (!matchesSearch(row, search)) setSearch("");
    const key = groupKey(row.groups?.[0]?.id ?? null);
    if (collapsed.has(key)) toggleGroup(key);
    setSelectedSessionId(sessionId);
    setScrollTarget({ id: sessionId, nonce: Date.now() });
  };

  useEffect(() => {
    if (!scrollTarget) return;
    const tile = tileRefs.current.get(scrollTarget.id);
    if (!tile) return;
    tile.scrollIntoView({ block: "center", behavior: scrollBehavior() });
    tile.focus({ preventScroll: true });
  }, [scrollTarget, view]);

  // «Панель сессии» открыта: фокус переходит в панель, чтобы клавиатура попала к её действиям.
  useEffect(() => {
    if (panelNonce > 0) sideRef.current?.focus({ preventScroll: true });
  }, [panelNonce]);

  const closePanel = () => {
    setPanelOpen(false);
    setFocusRequest(null);
    if (selectedSessionId) tileRefs.current.get(selectedSessionId)?.focus();
  };

  const controlHint = (row: LiveRow): string | null => {
    if (!canControl) return t("live.actions.readOnly");
    if (awaitingRecordedReview(row)) return t("live.actions.recorded");
    return null;
  };

  const liveNow = rows.some(isActive);

  const renderGroupBody = (groupRowsList: LiveRow[]) =>
    view === "table" ? (
      <div className="table-card">
        <SessionsTable
          sessions={groupRowsList}
          selectedId={selectedSessionId}
          onSelect={(id) => openPanel(id, null)}
          serverNow={serverNow()}
          showMode={modes.length > 1}
        />
      </div>
    ) : (
      <ul className="live-tiles">
        {groupRowsList.map((row) => (
          <StudentTile
            key={row.id}
            ref={(element) => {
              if (element) tileRefs.current.set(row.id, element);
              else tileRefs.current.delete(row.id);
            }}
            row={row}
            selected={row.id === selectedSessionId}
            onSelect={setSelectedSessionId}
            onAction={onTileAction}
            onReview={openReview}
            liveControl={canControl && !awaitingRecordedReview(row)}
            controlHint={controlHint(row)}
            timeFormat={timeFormat}
          />
        ))}
      </ul>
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
      <LiveOverview selectedExamId={examId} onOpenExam={chooseExam} autoOpen={autoOpen && !examId} />
      {exams.error !== null && <Alert tone="error">{describeError(exams.error, t)}</Alert>}
      {!exams.loading && exams.error === null && examList.length === 0 && <EmptyState compact text={t("monitoring.noExams")} />}

      {!examId ? (
        <EmptyState text={t("live.pickExam")} />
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
                <div className="segmented tinted live-view-toggle" role="group" aria-label={t("live.view.label")}>
                  {(["tiles", "table"] as const).map((item) => (
                    <button key={item} type="button" aria-pressed={view === item} onClick={() => chooseView(item)}>
                      <Icon name={item === "tiles" ? "monitor" : "questions"} size={16} />
                      {t(`live.view.${item}`)}
                    </button>
                  ))}
                </div>
              </div>
              {sessions.error !== null && <Alert tone="error">{describeError(sessions.error, t)}</Alert>}
              {totalSessions > rows.length && (
                <p className="muted" role="note">
                  {t("monitoring.partialList", { shown: rows.length, total: totalSessions })}
                </p>
              )}
              {!loaded && sessions.loading && (
                <ul className="live-tiles" aria-busy="true">
                  {Array.from({ length: 8 }, (_, index) => (
                    <li key={index} className="live-tile skeleton-tile">
                      <span className="skeleton live-skeleton-media" />
                      <span className="skeleton live-skeleton-line" />
                      <span className="skeleton live-skeleton-line short" />
                    </li>
                  ))}
                </ul>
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

            <div className="live-side-column">
              {panelOpen && selectedSession && (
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
              )}
              <div hidden={panelOpen && selectedSession !== null}>
                <EventFeed key={examId} examId={examId} version={feedVersion} selectedSessionId={selectedSessionId} onSelectSession={selectFromFeed} timeFormat={timeFormat} />
              </div>
              <section className="principle live-principle">
                <Icon name="info" size={18} />
                <p>{t("live.principle")}</p>
              </section>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
