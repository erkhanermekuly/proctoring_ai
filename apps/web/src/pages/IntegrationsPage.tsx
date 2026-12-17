import { useTranslation } from "react-i18next";

import { api } from "../api";
import { Alert } from "../components/Alert";
import { Icon } from "../components/Icon";
import { ConnectionList } from "../components/admin/ConnectionList";
import { IntegrationForm } from "../components/admin/IntegrationForm";
import { LmsClients } from "../components/admin/LmsClients";
import { useAsyncData } from "../hooks/useAsyncData";
import { describeError } from "../lib/errors";
import { timeoutSignal } from "../lib/time";
import type { Connection } from "../lib/types";
import "../styles/accounts.css";
import "../styles/admin-panel.css";

/** External systems: connection settings plus an honest description of how data arrives. */
export function IntegrationsPage() {
  const { t } = useTranslation();
  const connections = useAsyncData(
    (signal) => api<Connection[]>("/integrations", { signal: timeoutSignal(undefined, signal) }),
    [],
  );
  return (
    <div className="ap-integrations">
      <header className="ap-page-head">
        <div className="ap-head-text">
          <h1>{t("integrations.title")}</h1>
          <p>{t("integrations.intro")}</p>
        </div>
      </header>
      <div className="ap-rules-grid ap-rules-grid-wide">
        <div className="ap-col">
          {connections.error !== null && <Alert tone="error">{describeError(connections.error, t)}</Alert>}
          {connections.loading && !connections.data && (
            <p className="muted" role="status">
              {t("common.loading")}
            </p>
          )}
          {/* Ключи API для MOOC/LMS: выдача, отключение, смена секрета (app/lms_api.py) */}
          <LmsClients />
          <ConnectionList connections={connections.data ?? []} />
          <section className="ap-card ap-howto" aria-labelledby="integration-howto">
            <h2 className="ap-card-title" id="integration-howto">
              <Icon name="info" size={18} /> {t("integrations.howTitle")}
            </h2>
            <ul>
              <li>{t("integrations.howPlatonus")}</li>
              <li>{t("integrations.howCsv")}</li>
              <li>{t("integrations.howSso")}</li>
              <li>{t("integrations.howLms")}</li>
            </ul>
            <p className="ap-card-note">{t("integrations.howApi")}</p>
          </section>
        </div>
        <div className="ap-col">
          <IntegrationForm onCreated={connections.reload} />
        </div>
      </div>
    </div>
  );
}
