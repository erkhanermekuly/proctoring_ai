import { useState } from "react";
import { useTranslation } from "react-i18next";

import type { Connection } from "../../lib/types";
import { EmptyState } from "../EmptyState";
import { Icon } from "../Icon";
import { SyncJobList } from "./SyncJobList";

const MONOGRAM: Record<string, string> = { PLATONUS: "P", LDAP: "L", MOODLE: "M", OIDC: "ID", SAML2: "ID" };

/**
 * Saved connections. The platform does not pull data by itself: for Platonus the list
 * shows what the university connector has pushed (sync jobs); nothing is created from the UI.
 */
export function ConnectionList({ connections }: { connections: Connection[] }) {
  const { t } = useTranslation();
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <section className="ap-card" aria-labelledby="connections-title">
      <div className="ap-card-head">
        <h2 className="ap-card-title" id="connections-title">
          {t("integrations.list")} <span className="count">{connections.length}</span>
        </h2>
      </div>
      {connections.length === 0 ? (
        <EmptyState compact text={t("integrations.none")} />
      ) : (
        <ul className="ap-connections">
          {connections.map((item) => (
            <li key={item.id} className="ap-int-card">
              <div className="ap-int-head">
                <span className={`ap-int-logo ${item.provider.toLowerCase()}`} aria-hidden="true">
                  {MONOGRAM[item.provider] ?? item.provider.slice(0, 1)}
                </span>
                <div className="ap-int-title">
                  <b>{item.name}</b>
                  <small>{t(`integrations.providers.${item.provider}`, { defaultValue: item.provider })}</small>
                </div>
                <span className={`ap-int-status ${item.is_active ? "on" : "off"}`}>
                  <span className="ap-status-dot" aria-hidden="true" />
                  {item.is_active ? t("integrations.active") : t("integrations.inactive")}
                </span>
              </div>
              <dl className="ap-int-facts">
                <div className="ap-fact">
                  <dt>{t("integrations.endpoint")}</dt>
                  <dd>
                    <code className="ap-endpoint">{item.endpoint}</code>
                  </dd>
                </div>
                <div className="ap-fact">
                  <dt>{t("adminUi.integrations.secret")}</dt>
                  <dd>{item.has_secret ? t("integrations.hasSecret") : t("integrations.noSecret")}</dd>
                </div>
              </dl>
              <p className="ap-card-note">{t(`integrations.dataFlow.${item.provider}`, { defaultValue: "" })}</p>
              {item.provider === "PLATONUS" && (
                <button
                  type="button"
                  className="tonal"
                  aria-expanded={openId === item.id}
                  aria-label={t("integrations.jobsLabel", { name: item.name })}
                  onClick={() => setOpenId(openId === item.id ? null : item.id)}
                >
                  <Icon name={openId === item.id ? "chevronDown" : "chevronRight"} size={18} />
                  {openId === item.id ? t("integrations.hideJobs") : t("integrations.showJobs")}
                </button>
              )}
              {item.provider === "PLATONUS" && openId === item.id && <SyncJobList connectionId={item.id} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
