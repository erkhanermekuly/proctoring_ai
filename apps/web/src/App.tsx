import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, auth, isTransient, type User } from "./api";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Shell, type NavItem } from "./components/Shell";
import { CurrentUserContext } from "./lib/currentUser";
import { lmsIntent, saveLmsIntent, takeLaunchToken } from "./lib/lmsLaunch";
import { NavigationContext, type NavigationParams } from "./lib/navigation";
import { ExamModeProvider } from "./lib/examMode";
import { useExamMode } from "./lib/examModeContext";
import { PERMISSIONS, can, hasRole } from "./lib/permissions";
import { LoginPage } from "./pages/LoginPage";
import { releaseAttemptTemplate } from "./proctoring/identity/attemptTemplate";
import { OverviewPage } from "./pages/OverviewPage";
import { Icon } from "./components/Icon";

// Разделы загружаются по требованию: студент на слабом канале не скачивает код страниц
// персонала (мониторинг, авторинг, проверка, администрирование).
const AccountPage = lazy(() => import("./pages/AccountPage").then((m) => ({ default: m.AccountPage })));
const AppealsPage = lazy(() => import("./pages/AppealsPage").then((m) => ({ default: m.AppealsPage })));
const AuditPage = lazy(() => import("./pages/AuditPage").then((m) => ({ default: m.AuditPage })));
const ExamsAdminPage = lazy(() => import("./pages/ExamsAdminPage").then((m) => ({ default: m.ExamsAdminPage })));
const GradebookPage = lazy(() => import("./pages/GradebookPage").then((m) => ({ default: m.GradebookPage })));
const GradingPage = lazy(() => import("./pages/GradingPage").then((m) => ({ default: m.GradingPage })));
const IntegrationsPage = lazy(() => import("./pages/IntegrationsPage").then((m) => ({ default: m.IntegrationsPage })));
const Monitoring = lazy(() => import("./pages/Monitoring").then((m) => ({ default: m.Monitoring })));
const MyResultsPage = lazy(() => import("./pages/MyResultsPage").then((m) => ({ default: m.MyResultsPage })));
const AiCenterPage = lazy(() => import("./pages/AiCenterPage").then((m) => ({ default: m.AiCenterPage })));
const PoliciesPage = lazy(() => import("./pages/PoliciesPage").then((m) => ({ default: m.PoliciesPage })));
const QuestionBanksPage = lazy(() => import("./pages/QuestionBanksPage").then((m) => ({ default: m.QuestionBanksPage })));
const ReviewPage = lazy(() => import("./pages/ReviewPage").then((m) => ({ default: m.ReviewPage })));
const ReportsPage = lazy(() => import("./pages/ReportsPage").then((m) => ({ default: m.ReportsPage })));
const StudentExam = lazy(() => import("./pages/StudentExam").then((m) => ({ default: m.StudentExam })));
const UsersPage = lazy(() => import("./pages/UsersPage").then((m) => ({ default: m.UsersPage })));

const OrganizationSettings = (import.meta.env.VITE_DEV_INSTANCE === "true" || import.meta.env.VITE_ADMIN_CONTROLS === "true")
  ? lazy(() => import("./pages/OrganizationSettings")) : null;
const AgentMonitor = (import.meta.env.VITE_DEV_INSTANCE === "true" || import.meta.env.VITE_STUDY_RELEASE === "true")
  ? lazy(() => import("./studies/AgentMonitor")) : null;
const Pilot = lazy(() => import("./studies/Pilot"));

type View =
  | "studies"
  | "settings"
  | "agents"
  | "overview"
  | "exam"
  | "results"
  | "monitoring"
  | "review"
  | "ai"
  | "questions"
  | "exams"
  | "gradebook"
  | "grading"
  | "appeals"
  | "users"
  | "audit"
  | "policies"
  | "reports"
  | "integrations"
  | "account";
type Phase = "booting" | "offline" | "anonymous" | "ready";

export function App() {
  return (
    <ErrorBoundary>
      <ExamModeProvider>
        <AppContent />
      </ExamModeProvider>
    </ErrorBoundary>
  );
}

function AppContent() {
  const { t, i18n } = useTranslation();
  const examMode = useExamMode();
  const [phase, setPhase] = useState<Phase>("booting");
  const [user, setUser] = useState<User | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<View>("overview");
  const [viewParams, setViewParams] = useState<NavigationParams>({});
  const phaseRef = useRef<Phase>("booting");
  const loggingOut = useRef(false);
  phaseRef.current = phase;
  // boot не зависит от языка (иначе смена языка перезапускала бы загрузку).
  const tRef = useRef(t);
  tRef.current = t;

  const boot = useCallback(async () => {
    setPhase("booting");
    // Студент пришёл из LMS по ссылке #lms_launch=…: токен меняется на сессию, затем — его экзамен.
    const launchToken = takeLaunchToken();
    if (launchToken) {
      try {
        const launched = await auth.launch(launchToken);
        saveLmsIntent({ assignmentId: launched.assignmentId, returnUrl: launched.returnUrl });
        if (launched.status !== "authenticated" || launched.setupRequired) {
          // Незавершённая настройка (эталон лица) — шаги формы входа, затем экзамен.
          setPhase("anonymous");
          return;
        }
        setView("exam");
      } catch (cause) {
        if (isTransient(cause)) {
          setPhase("offline");
          return;
        }
        setNotice(tRef.current("lms.launchInvalid"));
        setPhase("anonymous");
        return;
      }
    } else {
      const restored = await auth.restore();
      if (restored === "offline") {
        setPhase("offline");
        return;
      }
      if (restored === "unauthenticated") {
        setPhase("anonymous");
        return;
      }
    }
    try {
      setUser(await api<User>("/auth/me"));
      setPhase("ready");
    } catch (cause) {
      // Сбой сети, 5xx или 429 — экран повтора; на форму входа ведёт только отказ в доступе.
      if (isTransient(cause)) setPhase("offline");
      else {
        auth.clear();
        setPhase("anonymous");
      }
    }
  }, []);

  useEffect(() => {
    void boot();
  }, [boot]);

  // Only a definitive loss of the refresh session logs the user out — never a network blip.
  useEffect(
    () =>
      auth.onChange((authenticated) => {
        if (authenticated) return;
        // Опорный шаблон лица попытки HYBRID_IDENTITY не переживает выход из учётной записи.
        releaseAttemptTemplate();
        if (phaseRef.current === "ready" && !loggingOut.current) setNotice(t("auth.sessionExpired"));
        loggingOut.current = false;
        setUser(null);
        setView("overview");
        setPhase("anonymous");
      }),
    [t],
  );

  const logout = useCallback(async () => {
    loggingOut.current = true;
    setNotice(null);
    await auth.logout();
  }, []);

  const showAgents = Boolean(AgentMonitor && user && hasRole(user, "ADMINISTRATOR") &&
    !user.roles.some(r => ["TEACHER", "STUDENT", "EXAM_COMMITTEE", "PROCTOR"].includes(r.code)));
  const items = useMemo<NavItem<View>[]>(() => {
    if (!user) return [];
    // Преподаватель создаёт вопросы прямо в экзамене (тестовые, с автопроверкой), поэтому
    // отдельные «Банк вопросов» и «Проверка работ» ему не показываются; администратору — да.
    const teacherOnly = hasRole(user, "TEACHER") && !hasRole(user, "ADMINISTRATOR");
    const all: Array<NavItem<View> & { show: boolean }> = [
      { id: "overview", icon: "overview", label: t("nav.overview"), show: true },
      { id: "studies", icon: "analytics", label: i18n.language.startsWith("kk") ? "Зерттеу" : i18n.language.startsWith("en") ? "Research" : "Исследование",
        show: (import.meta.env.VITE_DEV_INSTANCE === "true" || import.meta.env.VITE_STUDY_RELEASE === "true") && user.roles.filter(r => ["TEACHER", "ADMINISTRATOR", "STUDENT", "EXAM_COMMITTEE", "PROCTOR"].includes(r.code)).length === 1 &&
          (!user.roles.some(r => r.code === "EXAM_COMMITTEE") || user.roles.length === 1) },
      // Разделы студента — только для роли STUDENT (у администратора есть все права, но
      // сдавать экзамены он не должен видеть в меню).
      { id: "exam", icon: "exams", label: t("nav.exam"), show: hasRole(user, "STUDENT") && can(user, PERMISSIONS.sessionsSelf) },
      { id: "results", icon: "check", label: t("nav.results"), show: hasRole(user, "STUDENT") && can(user, PERMISSIONS.sessionsSelf) },
      { id: "monitoring", icon: "monitor", label: t("nav.monitoring"), show: can(user, PERMISSIONS.proctoringReview) },
      { id: "review", icon: "review", label: t("nav.review"), show: can(user, PERMISSIONS.proctoringReview) },
      { id: "exams", icon: "exams", label: t("nav.exams"), show: can(user, PERMISSIONS.examsManage, PERMISSIONS.examsOversee) },
      // Журнал: результаты групп по экзаменам в области пользователя (reports.read).
      { id: "gradebook", icon: "clipboard", label: t("nav.gradebook"), show: can(user, PERMISSIONS.reportsRead) },
      { id: "questions", icon: "questions", label: t("nav.questions"), show: !teacherOnly && can(user, PERMISSIONS.questionsManage) },
      { id: "grading", icon: "grading", label: t("nav.grading"), show: !teacherOnly && can(user, PERMISSIONS.examsGrade) },
      { id: "appeals", icon: "appeals", label: t("nav.appeals"), show: can(user, PERMISSIONS.appealsResolve) },
      { id: "reports", icon: "analytics", label: t("nav.reports"), show: can(user, PERMISSIONS.reportsRead) },
      { id: "ai", icon: "ai", label: t("nav.ai"), show: can(user, PERMISSIONS.policiesManage) },
      // Список пользователей организации — только администрирование (минимизация данных, ТЗ §22);
      // выбор студентов при назначении использует users.read внутри страницы экзаменов.
      // Преподаватель (groups.manage.own) видит здесь только свои группы и их студентов.
      {
        id: "users",
        icon: "users",
        label: can(user, PERMISSIONS.usersCreate) ? t("nav.users") : t("nav.myGroups"),
        show: can(user, PERMISSIONS.usersCreate, PERMISSIONS.groupsManageOwn),
      },
      { id: "settings", icon: "settings", show: showAgents, label: t("controls.title") },
      { id: "agents", icon: "ai", show: showAgents,
        label: i18n.language.startsWith("kk") ? "ЖИ агенттері" : i18n.language.startsWith("en") ? "AI agents" : "ИИ-агенты" },
      { id: "policies", icon: "settings", label: t("nav.policies"), show: can(user, PERMISSIONS.policiesManage) },
      { id: "audit", icon: "audit", label: t("nav.audit"), show: can(user, PERMISSIONS.auditRead) },
      { id: "integrations", icon: "integrations", label: t("nav.integrations"), show: can(user, PERMISSIONS.integrationsManage) },
      { id: "account", icon: "account", label: t("nav.account"), show: true },
    ];
    return all.filter((item) => item.show).map(({ show: _show, ...item }) => item);
  }, [user, t, i18n.language, showAgents]);

  const activeView: View = items.some((item) => item.id === view) ? view : "overview";
  const navigation = useMemo(
    () => ({
      view: activeView,
      params: viewParams,
      navigate: (next: string, params: NavigationParams = {}) => {
        if (examMode.active) return;
        setViewParams(params);
        setView(next as View);
      },
    }),
    [activeView, viewParams, examMode.active],
  );

  if (phase === "booting") {
    return (
      <div className="boot" role="status">
        <span className="cds-loading" aria-hidden="true" />
        <p>{t("app.loading")}</p>
      </div>
    );
  }

  if (phase === "offline") {
    return (
      <div className="boot" role="alert">
        <Icon name="wifi" size={40} className="boot-icon" />
        <h1>{t("app.offlineTitle")}</h1>
        <p>{t("app.offlineText")}</p>
        <button type="button" className="btn btn-primary" onClick={() => void boot()}>
          {t("app.retry")}
        </button>
      </div>
    );
  }

  if (phase === "anonymous" || !user) {
    return (
      <LoginPage
        notice={notice}
        onSuccess={(me) => {
          setNotice(null);
          setUser(me);
          if (lmsIntent()?.assignmentId) setView("exam");
          setPhase("ready");
        }}
      />
    );
  }

  return (
    <Shell
      user={user}
      items={items}
      view={activeView}
      onNavigate={(next) => {
        if (examMode.active) return;
        setViewParams({});
        setView(next);
      }}
      onLogout={() => {
        if (!examMode.active) void logout();
      }}
    >
      {/* Права вошедшего пользователя доступны страницам через useCurrentUser()/useCan(). */}
      <CurrentUserContext.Provider value={user}>
        <NavigationContext.Provider value={navigation}>
        <Suspense
          fallback={
            <div className="page-loading" role="status">
              {t("app.loading")}
            </div>
          }
        >
          {activeView === "overview" && <OverviewPage user={user} go={setView} sections={items} onOpen={(next) => navigation.navigate(next)} />}
          {activeView === "exam" && <StudentExam onOpenResults={() => setView("results")} />}
          {activeView === "results" && <MyResultsPage />}
          {activeView === "monitoring" && <Monitoring />}
          {activeView === "review" && <ReviewPage />}
          {activeView === "settings" && showAgents && OrganizationSettings && <OrganizationSettings key={user.id} links={items.filter(item => !["settings", "account", "overview"].includes(item.id))} go={navigation.navigate} />}
          {activeView === "agents" && showAgents && AgentMonitor && <AgentMonitor key={user.id} />}
          {activeView === "ai" && <AiCenterPage />}
          {activeView === "questions" && <QuestionBanksPage />}
          {activeView === "exams" && <ExamsAdminPage />}
          {activeView === "gradebook" && <GradebookPage />}
          {activeView === "grading" && <GradingPage />}
          {activeView === "appeals" && <AppealsPage />}
          {activeView === "users" && <UsersPage user={user} />}
          {activeView === "audit" && <AuditPage />}
          {activeView === "policies" && <PoliciesPage />}
          {activeView === "studies" && <Pilot key={user.id} uid={user.id} />}
          {activeView === "reports" && <ReportsPage />}
          {activeView === "integrations" && <IntegrationsPage />}
          {activeView === "account" && <AccountPage />}
        </Suspense>
        </NavigationContext.Provider>
      </CurrentUserContext.Provider>
    </Shell>
  );
}
