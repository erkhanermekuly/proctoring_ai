import { useTranslation } from "react-i18next";

import { Icon, type IconName } from "../../Icon";
import type { LiveKpis as Kpis } from "./liveModel";

interface Tile {
  key: string;
  tone: string;
  icon: IconName;
  label: string;
  value: number;
  sub: string;
}

/** Четыре показателя экрана (без спарклайнов: исторического ряда у API нет). */
export function LiveKpis({ kpis, loading }: { kpis: Kpis | null; loading: boolean }) {
  const { t } = useTranslation();
  if (!kpis) {
    return (
      <div className="kpi-grid live-kpis" aria-busy={loading}>
        {[0, 1, 2, 3].map((index) => (
          <div key={index} className="kpi">
            <span className="skeleton live-kpi-skeleton" />
          </div>
        ))}
      </div>
    );
  }
  const share = kpis.active > 0 ? Math.round((kpis.ok / kpis.active) * 100) : 0;
  const tiles: Tile[] = [
    { key: "online", tone: "tone-ai", icon: "users", label: t("live.kpi.online"), value: kpis.online, sub: t("live.kpi.of", { total: kpis.total }) },
    { key: "ok", tone: "tone-ok", icon: "shieldCheck", label: t("live.kpi.ok"), value: kpis.ok, sub: kpis.active > 0 ? t("live.kpi.share", { percent: share }) : "" },
    {
      key: "attention",
      tone: "tone-att",
      icon: "eye",
      label: t("live.kpi.attention"),
      value: kpis.attention,
      sub: kpis.suspicion > 0 ? t("live.kpi.suspicion", { count: kpis.suspicion }) : "",
    },
    { key: "violation", tone: "tone-vio", icon: "warning", label: t("live.kpi.violation"), value: kpis.violation, sub: t("live.kpi.toReview", { count: kpis.openIncidents }) },
  ];
  return (
    <div className="live-kpi-wrap">
      <ul className="kpi-grid live-kpis" aria-describedby="live-kpi-definition">
        {tiles.map((tile) => (
          <li key={tile.key} className={`kpi ${tile.tone}`}>
            <span className="kpi-icon" aria-hidden="true">
              <Icon name={tile.icon} size={22} strokeWidth={1.9} />
            </span>
            <span className="kpi-body">
              <span className="kpi-label">{tile.label}</span>
              <span className="kpi-value">
                <strong>{tile.value}</strong>
                {tile.sub && <span>{tile.sub}</span>}
              </span>
            </span>
          </li>
        ))}
      </ul>
      <p id="live-kpi-definition" className="sr-only">
        {t("live.kpi.definition")}
      </p>
    </div>
  );
}
