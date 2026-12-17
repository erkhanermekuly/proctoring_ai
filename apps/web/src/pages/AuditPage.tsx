import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { apiWithHeaders } from "../api";
import { Alert } from "../components/Alert";
import { EmptyState } from "../components/EmptyState";
import { PageHeader } from "../components/PageHeader";
import { AUDIT_FAMILIES, AUDIT_OBJECT_TYPES, auditDateRange } from "../components/admin/auditActions";
import { AuditEntryDetails } from "../components/users/AuditEntryDetails";
import { Pagination } from "../components/users/Pagination";
import { useAsyncData } from "../hooks/useAsyncData";
import { describeError } from "../lib/errors";
import { formatDateTime } from "../lib/format";
import { timeoutSignal } from "../lib/time";
import type { AuditEntry } from "../lib/types";
import "../styles/accounts.css";

const PAGE_SIZE = 50;

export function AuditPage() {
  const { t, i18n } = useTranslation();
  const ids = { action: useId(), object: useId(), actor: useId(), from: useId(), to: useId(), dates: useId() };
  const [action, setAction] = useState("");
  const [objectType, setObjectType] = useState("");
  const [actorQuery, setActorQuery] = useState("");
  const [actor, setActor] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [offset, setOffset] = useState(0);
  const range = auditDateRange(dateFrom, dateTo);

  useEffect(() => {
    const timer = setTimeout(() => {
      setActor(actorQuery.trim());
      setOffset(0);
    }, 300);
    return () => clearTimeout(timer);
  }, [actorQuery]);

  const entries = useAsyncData(
    async (signal) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (action) params.set("action", action);
      if (objectType) params.set("object_type", objectType);
      if (actor) params.set("actor", actor);
      if (range.createdFrom) params.set("created_from", range.createdFrom);
      if (range.createdTo) params.set("created_to", range.createdTo);
      const { data, headers } = await apiWithHeaders<AuditEntry[]>(`/admin/audit-logs?${params.toString()}`, {
        signal: timeoutSignal(undefined, signal),
      });
      const total = Number(headers.get("X-Total-Count"));
      return { items: data, total: Number.isFinite(total) ? total : data.length };
    },
    [action, objectType, actor, range.createdFrom, range.createdTo, offset],
    !range.invalid,
  );

  const actionLabel = (code: string) => t(`audit.actions.${code}`, { defaultValue: code });
  const familyLabel = (key: string) => t(`audit.families.${key}`, { defaultValue: key });
  const page = entries.data;
  return (
    <>
      <PageHeader eyebrow={t("audit.eyebrow")} title={t("audit.title")} intro={t("audit.intro")} />
      <section className="content-card table-card">
        <div className="filters">
          <div className="field">
            <label htmlFor={ids.action}>{t("audit.filterAction")}</label>
            <select
              id={ids.action}
              value={action}
              onChange={(event) => {
                setAction(event.target.value);
                setOffset(0);
              }}
            >
              <option value="">{t("audit.allActions")}</option>
              {AUDIT_FAMILIES.map((family) => (
                <optgroup key={family.key} label={familyLabel(family.key)}>
                  <option value={family.prefix}>{t("audit.familyAll", { family: familyLabel(family.key) })}</option>
                  {family.actions.map((code) => (
                    <option key={code} value={code}>
                      {actionLabel(code)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={ids.object}>{t("audit.filterObject")}</label>
            <select
              id={ids.object}
              value={objectType}
              onChange={(event) => {
                setObjectType(event.target.value);
                setOffset(0);
              }}
            >
              <option value="">{t("audit.allObjects")}</option>
              {AUDIT_OBJECT_TYPES.map((type) => (
                <option key={type} value={type}>
                  {t(`audit.objects.${type}`, { defaultValue: type })}
                </option>
              ))}
            </select>
          </div>
          <div className="field grow">
            <label htmlFor={ids.actor}>{t("audit.filterActor")}</label>
            <input id={ids.actor} type="search" value={actorQuery} onChange={(event) => setActorQuery(event.target.value)} autoComplete="off" />
          </div>
          <div className="field">
            <label htmlFor={ids.from}>{t("audit.filterFrom")}</label>
            <input
              id={ids.from}
              type="date"
              value={dateFrom}
              max={dateTo || undefined}
              aria-describedby={ids.dates}
              aria-invalid={range.invalid}
              onChange={(event) => {
                setDateFrom(event.target.value);
                setOffset(0);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={ids.to}>{t("audit.filterTo")}</label>
            <input
              id={ids.to}
              type="date"
              value={dateTo}
              min={dateFrom || undefined}
              aria-describedby={ids.dates}
              aria-invalid={range.invalid}
              onChange={(event) => {
                setDateTo(event.target.value);
                setOffset(0);
              }}
            />
          </div>
        </div>
        <p id={ids.dates} className="muted small-text">
          {t("audit.dateHint")}
        </p>
        {range.invalid && <Alert tone="warning">{t("audit.dateRangeInvalid")}</Alert>}
        {!range.invalid && entries.error !== null && <Alert tone="error">{describeError(entries.error, t)}</Alert>}
        {entries.loading && (
          <p className="muted" role="status">
            {t("common.loading")}
          </p>
        )}
        {!range.invalid && page && page.items.length === 0 && <EmptyState compact text={t("audit.none")} />}
        {!range.invalid && page && page.items.length > 0 && (
          <table>
            <thead>
              <tr>
                <th scope="col">{t("audit.colTime")}</th>
                <th scope="col">{t("audit.colAction")}</th>
                <th scope="col">{t("audit.colObject")}</th>
                <th scope="col">{t("audit.colActor")}</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((entry) => (
                <tr key={entry.id}>
                  <td>{formatDateTime(entry.created_at, i18n.language)}</td>
                  <td>
                    {actionLabel(entry.action)}
                    <small>
                      <code>{entry.action}</code>
                    </small>
                    <AuditEntryDetails entry={entry} />
                  </td>
                  <td>
                    {t(`audit.objects.${entry.object_type}`, { defaultValue: entry.object_type })}
                    {entry.object_id && <small className="mono">{entry.object_id}</small>}
                  </td>
                  <td>
                    {entry.actor_id ? (entry.actor_name ?? t("audit.unknownActor")) : t("common.system")}
                    {entry.actor_email && <small>{entry.actor_email}</small>}
                    {entry.ip_address && <small>{t("audit.ip", { ip: entry.ip_address })}</small>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {!range.invalid && page && <Pagination total={page.total} limit={PAGE_SIZE} offset={offset} onChange={setOffset} label={t("audit.pagination")} />}
      </section>
    </>
  );
}
