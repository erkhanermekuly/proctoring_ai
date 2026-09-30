import { useTranslation } from "react-i18next";

import { api } from "../../api";
import { useAsyncData } from "../../hooks/useAsyncData";
import { describeError } from "../../lib/errors";
import { formatDateTime } from "../../lib/format";
import { timeoutSignal } from "../../lib/time";
import type { SyncJob } from "../../lib/types/accounts";
import { Alert } from "../Alert";

/** Recent data deliveries of the university connector for one Platonus connection. */
export function SyncJobList({ connectionId }: { connectionId: string }) {
  const { t, i18n } = useTranslation();
  const jobs = useAsyncData(
    (signal) =>
      api<SyncJob[]>(`/integrations/${encodeURIComponent(connectionId)}/sync-jobs?limit=10`, {
        signal: timeoutSignal(undefined, signal),
      }),
    [connectionId],
  );
  if (jobs.error !== null) return <Alert tone="error">{describeError(jobs.error, t)}</Alert>;
  if (!jobs.data) {
    return (
      <p className="muted" role="status">
        {t("common.loading")}
      </p>
    );
  }
  if (jobs.data.length === 0) return <p className="muted">{t("integrations.noJobs")}</p>;
  return (
    <ul className="ap-sync-jobs">
      {jobs.data.map((job) => (
        <li key={job.id} data-status={job.status}>
          <span className="ap-status-dot" aria-hidden="true" />
          <b>{formatDateTime(job.started_at, i18n.language)}</b> ·{" "}
          {t(`integrations.jobStatus.${job.status}`, { defaultValue: job.status })} ·{" "}
          {t("integrations.jobCounts", {
            created: job.counts.created ?? 0,
            updated: job.counts.updated ?? 0,
            unchanged: job.counts.unchanged ?? 0,
          })}
        </li>
      ))}
    </ul>
  );
}
