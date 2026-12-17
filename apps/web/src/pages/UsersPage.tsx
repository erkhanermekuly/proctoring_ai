import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, type User } from "../api";
import { Alert } from "../components/Alert";
import { Icon } from "../components/Icon";
import { GroupsTab } from "../components/users/GroupsTab";
import { ImportTab } from "../components/users/ImportTab";
import { IntegrationCards } from "../components/users/IntegrationCards";
import { Tabs, type TabItem } from "../components/users/Tabs";
import { UsersTab } from "../components/users/UsersTab";
import { useAsyncData } from "../hooks/useAsyncData";
import { describeError } from "../lib/errors";
import { PERMISSIONS, can } from "../lib/permissions";
import { timeoutSignal } from "../lib/time";
import type { GroupList } from "../lib/types/accounts";
import "../styles/accounts.css";
import "../styles/admin-panel.css";

type Tab = "users" | "groups" | "import";

/**
 * User administration (ТЗ §10): users, roles, blocking, password/MFA/face reset, groups, CSV
 * import, and the university integrations at a glance. A teacher (groups.manage.own without
 * users.create) sees only their own groups: creates them, adds and imports students.
 */
export function UsersPage({ user }: { user: User }) {
  const administrator = can(user, PERMISSIONS.usersCreate);
  return administrator ? <AdministrationPage user={user} /> : <TeacherGroupsPage />;
}

function TeacherGroupsPage() {
  const { t } = useTranslation();
  const groups = useAsyncData(
    (signal) => api<GroupList>("/admin/groups?limit=500&mine=true", { signal: timeoutSignal(undefined, signal) }),
    [],
  );
  const items = groups.data?.items ?? [];
  const students = items.reduce((sum, group) => sum + group.member_count, 0);
  return (
    <div className="ap-users">
      <header className="ap-page-head">
        <div className="ap-head-text">
          <h1>{t("groups.teacherTitle")}</h1>
          <p>{t("groups.teacherIntro")}</p>
        </div>
      </header>
      {groups.data && (
        <div className="kpi-grid ap-kpis">
          <div className="kpi">
            <span className="kpi-icon" aria-hidden="true">
              <Icon name="group" size={22} />
            </span>
            <span className="kpi-body">
              <span className="kpi-label">{t("adminUi.groups.kpiGroups")}</span>
              <span className="kpi-value">
                <strong>{items.length}</strong>
              </span>
            </span>
          </div>
          <div className="kpi tone-ok">
            <span className="kpi-icon" aria-hidden="true">
              <Icon name="user" size={22} />
            </span>
            <span className="kpi-body">
              <span className="kpi-label">{t("adminUi.groups.kpiStudents")}</span>
              <span className="kpi-value">
                <strong>{students}</strong>
              </span>
            </span>
          </div>
        </div>
      )}
      {groups.error !== null && <Alert tone="error">{describeError(groups.error, t)}</Alert>}
      <GroupsTab groups={items} canCreate studentsOnly onChanged={groups.reload} />
    </div>
  );
}

function AdministrationPage({ user }: { user: User }) {
  const { t } = useTranslation();
  const prefix = useId();
  const [tab, setTab] = useState<Tab>("users");
  const [createOpen, setCreateOpen] = useState(false);
  const groups = useAsyncData(
    (signal) => api<GroupList>("/admin/groups?limit=500", { signal: timeoutSignal(undefined, signal) }),
    [],
  );
  const canImport = can(user, PERMISSIONS.groupsManage) && can(user, PERMISSIONS.usersCreate);
  const canIntegrations = can(user, PERMISSIONS.integrationsManage);
  const items: TabItem<Tab>[] = [
    { id: "users", label: t("users.tabUsers"), icon: "users" },
    { id: "groups", label: t("users.tabGroups"), icon: "group" },
    ...(canImport ? [{ id: "import" as const, label: t("users.tabImport"), icon: "upload" as const }] : []),
  ];
  const groupList = groups.data?.items ?? [];
  return (
    <div className="ap-users">
      <header className="ap-page-head">
        <div className="ap-head-text">
          <h1>{canIntegrations ? t("adminUi.users.title") : t("users.title")}</h1>
          <p>{canIntegrations ? t("adminUi.users.intro") : t("users.intro")}</p>
        </div>
        <div className="page-actions">
          {canImport && (
            <button type="button" className="secondary" onClick={() => setTab("import")}>
              <Icon name="upload" size={18} />
              {t("adminUi.users.importCsv")}
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            aria-expanded={tab === "users" && createOpen}
            onClick={() => {
              setTab("users");
              setCreateOpen(true);
            }}
          >
            <Icon name="plus" size={18} />
            {t("adminUi.users.add")}
          </button>
        </div>
      </header>
      {canIntegrations && <IntegrationCards />}
      <Tabs items={items} active={tab} onChange={setTab} label={t("users.tabsLabel")} idPrefix={prefix} />
      {groups.error !== null && <Alert tone="error">{describeError(groups.error, t)}</Alert>}
      <div role="tabpanel" id={`${prefix}-panel-${tab}`} aria-labelledby={`${prefix}-tab-${tab}`} className="ap-stack">
        {tab === "users" && <UsersTab currentUser={user} groups={groupList} createOpen={createOpen} onCreateOpenChange={setCreateOpen} />}
        {tab === "groups" && <GroupsTab groups={groupList} canCreate={can(user, PERMISSIONS.groupsManage)} onChanged={groups.reload} />}
        {tab === "import" && canImport && <ImportTab onImported={groups.reload} />}
      </div>
    </div>
  );
}
