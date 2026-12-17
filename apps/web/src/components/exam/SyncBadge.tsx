import { useTranslation } from "react-i18next";

import type { SyncState } from "../../hooks/useAutosave";

const META: Record<SyncState, { icon: string; key: string; tone: string }> = {
  synced: { icon: "✓", key: "exam.runner.syncSynced", tone: "success" },
  local: { icon: "◔", key: "exam.runner.syncLocal", tone: "info" },
  syncing: { icon: "…", key: "exam.runner.syncSyncing", tone: "info" },
  retrying: { icon: "↻", key: "delivery.sync.retrying", tone: "warning" },
  conflict: { icon: "▲", key: "exam.runner.syncConflict", tone: "warning" },
  rejected: { icon: "✕", key: "delivery.sync.rejected", tone: "danger" },
};

/**
 * Per-question save state. Deliberately not a live region: it changes on every keystroke;
 * meaningful transitions are announced once by `SyncAnnouncer`.
 */
export function SyncBadge({ state }: { state: SyncState }) {
  const { t } = useTranslation();
  const meta = META[state];
  return (
    <span className={`badge ${meta.tone}`}>
      <span aria-hidden="true">{meta.icon}</span> {t(meta.key)}
    </span>
  );
}
