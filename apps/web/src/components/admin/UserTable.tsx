import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type { User } from "../../api";
import { formatDateTime, initials } from "../../lib/format";
import { EmptyState } from "../EmptyState";

interface UserTableProps {
  users: User[];
  /** Account state details (groups, setup warnings, last sign-in) for administrators. */
  detailed?: boolean;
  /** Content of the «⋯» cell (the actions menu). */
  actions?: (user: User) => ReactNode;
}

/** Avatar colours: all of them keep white initials at ≥ 4.5:1. */
const AVATAR_COLOURS = ["#3e47d9", "#0b7f6a", "#5b3fd9", "#b42333", "#1d5bc7", "#9c4300", "#a0306a", "#2f6b8f"];

function avatarColour(seed: string): string {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return AVATAR_COLOURS[hash % AVATAR_COLOURS.length];
}

const ROLE_TONE: Record<string, string> = {
  STUDENT: "student",
  TEACHER: "teacher",
  PROCTOR: "proctor",
  ADMINISTRATOR: "admin",
  SUPER_ADMIN: "admin",
  EXAM_COMMITTEE: "committee",
};

/** Setup problems of an account that need an administrator's attention (shown under the status). */
function setupNotes(user: User, t: (key: string) => string): string[] {
  const notes: string[] = [];
  if (user.must_change_password) notes.push(t("users.mustChangePassword"));
  const isStudent = user.roles.some((role) => role.code === "STUDENT");
  if ((user.face_required ?? isStudent) && user.face_enrolled === false) notes.push(t("adminUi.users.noFace"));
  if (user.mfa_required && !user.mfa_enabled) notes.push(t("adminUi.users.mfaMissing"));
  return notes;
}

/**
 * Users as in the design: coloured initials, name and e-mail, role pills, groups, status with a
 * dot and a word (setup warnings under it), last sign-in and the actions menu.
 */
export function UserTable({ users, detailed = false, actions }: UserTableProps) {
  const { t, i18n } = useTranslation();
  if (users.length === 0) return <EmptyState compact text={t("users.none")} />;
  return (
    <div className="ap-table-scroll">
      <table className="ap-table ap-users-table">
        <caption className="sr-only">{t("users.list")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("adminUi.users.colUser")}</th>
            <th scope="col">{t("users.colRoles")}</th>
            {detailed && <th scope="col">{t("adminUi.users.colGroup")}</th>}
            <th scope="col">{t("users.colStatus")}</th>
            {detailed && <th scope="col">{t("users.colLastLogin")}</th>}
            {actions && (
              <th scope="col">
                <span className="sr-only">{t("common.actions")}</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {users.map((user) => {
            const active = user.status === "ACTIVE";
            const notes = detailed ? setupNotes(user, t) : [];
            return (
              <tr key={user.id}>
                <td>
                  <div className="ap-user-cell">
                    <span className="ap-avatar" style={{ background: avatarColour(user.email) }} aria-hidden="true">
                      {initials(user.full_name)}
                    </span>
                    <span className="ap-user-text">
                      <b>{user.full_name}</b>
                      <small>{user.email}</small>
                    </span>
                  </div>
                </td>
                <td>
                  <span className="ap-roles">
                    {user.roles.map((role) => (
                      <span key={role.code} className={`ap-role ${ROLE_TONE[role.code] ?? "other"}`}>
                        {t(`roles.${role.code}`, { defaultValue: role.name })}
                      </span>
                    ))}
                  </span>
                </td>
                {detailed && <td className="ap-groups-cell">{(user.groups ?? []).map((group) => group.name).join(", ") || t("common.empty")}</td>}
                <td>
                  <span className={`ap-status ${active ? "ok" : "off"}`}>
                    <span className="ap-status-dot" aria-hidden="true" />
                    {t(`users.${user.status}`, { defaultValue: user.status })}
                  </span>
                  {notes.map((note) => (
                    <span key={note} className="ap-status warn">
                      <span className="ap-status-dot" aria-hidden="true" />
                      {note}
                    </span>
                  ))}
                </td>
                {detailed && <td className="ap-muted-cell">{user.last_login_at ? formatDateTime(user.last_login_at, i18n.language) : t("users.neverSignedIn")}</td>}
                {actions && <td className="ap-cell-action">{actions(user)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
