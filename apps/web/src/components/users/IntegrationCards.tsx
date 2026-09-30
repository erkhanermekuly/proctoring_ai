import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { formatDateTime, formatNumber } from "../../lib/format";
import { useNavigation } from "../../lib/navigation";
import { timeoutSignal } from "../../lib/time";
import type { Connection } from "../../lib/types";
import type { SyncJob } from "../../lib/types/accounts";
import { Icon } from "../Icon";

const MONOGRAM: Record<string, string> = { PLATONUS: "P", LDAP: "L", MOODLE: "M", OIDC: "ID", SAML2: "ID" };

/** Last delivery of the university connector (Platonus): when, how it ended and what it brought. */
function LastDelivery({ connectionId }: { connectionId: string }) {
  const { t, i18n } = useTranslation();
  const jobs = useAsyncData(
    (signal) =>
      api<SyncJob[]>(`/integrations/${encodeURIComponent(connectionId)}/sync-jobs?limit=1`, {
        signal: timeoutSignal(undefined, signal),
      }),
    [connectionId],
  );
  const job = jobs.data?.[0];
  const counts = job?.counts ?? {};
  return (
    <>
      <div className="ap-fact">
        <dt>{t("adminUi.integrations.lastSync")}</dt>
        <dd>
          {jobs.error !== null
            ? t("adminUi.integrations.unknown")
            : !jobs.data
              ? t("common.loading")
              : job
                ? `${formatDateTime(job.finished_at ?? job.started_at, i18n.language)} · ${t(`integrations.jobStatus.${job.status}`, { defaultValue: job.status })}`
                : t("adminUi.integrations.never")}
        </dd>
      </div>
      <div className="ap-fact">
        <dt>{t("adminUi.integrations.received")}</dt>
        <dd>
          {job
            ? t("adminUi.integrations.counts", {
                created: formatNumber(counts.created ?? 0, i18n.language),
                updated: formatNumber(counts.updated ?? 0, i18n.language),
              })
            : t("common.empty")}
        </dd>
      </div>
    </>
  );
}

function ConnectionCard({ connection }: { connection: Connection }) {
  const { t } = useTranslation();
  const { navigate } = useNavigation();
  const provider = connection.provider;
  return (
    <article className="ap-int-card" aria-label={connection.name}>
      <div className="ap-int-head">
        <span className={`ap-int-logo ${provider.toLowerCase()}`} aria-hidden="true">
          {MONOGRAM[provider] ?? provider.slice(0, 1)}
        </span>
        <div className="ap-int-title">
          <b>{connection.name}</b>
          <small>{t(`adminUi.integrations.kind.${provider}`, { defaultValue: t(`integrations.providers.${provider}`, { defaultValue: provider }) })}</small>
        </div>
        <span className={`ap-int-status ${connection.is_active ? "on" : "off"}`}>
          <span className="ap-status-dot" aria-hidden="true" />
          {connection.is_active ? t("integrations.active") : t("integrations.inactive")}
        </span>
      </div>
      <dl className="ap-int-facts">
        {provider === "PLATONUS" ? (
          <LastDelivery connectionId={connection.id} />
        ) : (
          <>
            <div className="ap-fact">
              <dt>{t("adminUi.integrations.exchange")}</dt>
              <dd>{t(`adminUi.integrations.flow.${provider}`, { defaultValue: t("adminUi.integrations.flow.other") })}</dd>
            </div>
            <div className="ap-fact">
              <dt>{t("adminUi.integrations.secret")}</dt>
              <dd>{connection.has_secret ? t("adminUi.integrations.secretStored") : t("adminUi.integrations.secretMissing")}</dd>
            </div>
          </>
        )}
      </dl>
      <button type="button" className="tonal" onClick={() => navigate("integrations")} aria-label={t("adminUi.integrations.configureNamed", { name: connection.name })}>
        {t("adminUi.integrations.configure")}
      </button>
    </article>
  );
}

/**
 * Integration cards of the users page, built from GET /integrations (real connections only; the
 * data they deliver is shown for Platonus). Without connections — one card inviting to connect.
 */
export function IntegrationCards() {
  const { t } = useTranslation();
  const { navigate } = useNavigation();
  const connections = useAsyncData(
    (signal) => api<Connection[]>("/integrations", { signal: timeoutSignal(undefined, signal) }),
    [],
  );
  if (connections.error !== null) return null;
  const items = connections.data ?? [];
  return (
    <section className="ap-int-grid" aria-label={t("adminUi.integrations.cardsLabel")} aria-busy={connections.loading}>
      {connections.loading && !connections.data && <div className="ap-int-card skeleton ap-int-skeleton" aria-hidden="true" />}
      {items.map((connection) => (
        <ConnectionCard key={connection.id} connection={connection} />
      ))}
      {connections.data && items.length === 0 && (
        <article className="ap-int-card ap-int-empty" aria-label={t("adminUi.integrations.emptyTitle")}>
          <div className="ap-int-head">
            <span className="ap-int-logo none" aria-hidden="true">
              <Icon name="integrations" size={22} />
            </span>
            <div className="ap-int-title">
              <b>{t("adminUi.integrations.emptyTitle")}</b>
              <small>{t("adminUi.integrations.emptyKind")}</small>
            </div>
            <span className="ap-int-status off">
              <span className="ap-status-dot" aria-hidden="true" />
              {t("adminUi.integrations.notConnected")}
            </span>
          </div>
          <p className="ap-card-note">{t("adminUi.integrations.emptyText")}</p>
          <button type="button" className="secondary ap-connect" onClick={() => navigate("integrations")}>
            {t("adminUi.integrations.connect")}
          </button>
        </article>
      )}
    </section>
  );
}
