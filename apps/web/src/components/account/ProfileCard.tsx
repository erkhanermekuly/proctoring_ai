import { useTranslation } from "react-i18next";

import type { User } from "../../api";
import { formatDateTime } from "../../lib/format";
import { StatusBadge } from "../StatusBadge";

/** Own profile: identity, roles, groups and the last sign-in (read-only). */
export function ProfileCard({ user }: { user: User }) {
  const { t, i18n } = useTranslation();
  const groups = user.groups ?? [];
  return (
    <section className="content-card">
      <h3>{t("account.profile.title")}</h3>
      <dl className="summary-list">
        <dt>{t("account.profile.name")}</dt>
        <dd>{user.full_name}</dd>
        <dt>{t("account.profile.email")}</dt>
        <dd>{user.email}</dd>
        <dt>{t("account.profile.roles")}</dt>
        <dd>{user.roles.map((role) => t(`roles.${role.code}`, { defaultValue: role.name })).join(", ")}</dd>
        <dt>{t("account.profile.groups")}</dt>
        <dd>{groups.length > 0 ? groups.map((group) => group.name).join(", ") : t("account.profile.noGroups")}</dd>
        <dt>{t("account.profile.status")}</dt>
        <dd>
          <StatusBadge
            kind="plain"
            value={t(`users.${user.status}`, { defaultValue: user.status })}
            tone={user.status === "ACTIVE" ? "success" : "muted"}
          />
        </dd>
        {(user.face_required || user.face_enrolled) && (
          <>
            <dt>{t("account.profile.face")}</dt>
            <dd>
              <StatusBadge
                kind="plain"
                value={user.face_enrolled ? t("account.profile.faceEnrolled") : t("account.profile.faceMissing")}
                tone={user.face_enrolled ? "success" : "warning"}
              />
              <small className="muted">{t("account.profile.faceHint")}</small>
            </dd>
          </>
        )}
        <dt>{t("account.profile.lastLogin")}</dt>
        <dd>{formatDateTime(user.last_login_at ?? null, i18n.language)}</dd>
        <dt>{t("account.profile.created")}</dt>
        <dd>{formatDateTime(user.created_at ?? null, i18n.language)}</dd>
      </dl>
    </section>
  );
}
