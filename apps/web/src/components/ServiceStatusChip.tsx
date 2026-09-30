import { useTranslation } from "react-i18next";

import type { ServiceStatus } from "../hooks/useServiceStatus";

const ICONS: Record<ServiceStatus["state"], string> = {
  checking: "…",
  ok: "✓",
  degraded: "▲",
  down: "✕",
  unknown: "?",
};

export function ServiceStatusChip({ status }: { status: ServiceStatus }) {
  const { t } = useTranslation();
  const detail =
    status.apiOk === null
      ? undefined
      : t("services.detail", {
          api: status.apiOk ? t("services.ok") : t("services.down"),
          deps:
            status.dependenciesOk === null
              ? t("services.unknown")
              : status.dependenciesOk
                ? t("services.ready")
                : t("services.notReady"),
        });
  return (
    <span className={`service-chip ${status.state}`} role="status" title={detail}>
      <span aria-hidden="true">{ICONS[status.state]}</span>
      <span>
        {t("services.title")}: {t(`services.${status.state}`)}
      </span>
    </span>
  );
}
