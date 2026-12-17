import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { intlLocale } from "../../i18n";
import { formatNumber } from "../../lib/format";
import { niceMax, ticks, useElementWidth } from "../analytics/chart";
import type { ThroughputBucket } from "./types";

const HEIGHT = 230;
const MARGIN = { top: 14, right: 8, bottom: 28, left: 36 };
const SERIES = ["ai", "browser", "other"] as const;
type Series = (typeof SERIES)[number];

/** Events received per 10 minutes over the last hour, stacked by source (AI / browser / other). */
export function ThroughputChart({ buckets }: { buckets: ThroughputBucket[] }) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const [box, width] = useElementWidth<HTMLDivElement>(400);
  const [active, setActive] = useState<number | null>(null);
  const time = new Intl.DateTimeFormat(intlLocale(i18n.language), { hour: "2-digit", minute: "2-digit" });
  const total = (bucket: ThroughputBucket) => bucket.ai + bucket.browser + bucket.other;
  const max = niceMax(Math.max(0, ...buckets.map(total)), 4);
  const plotWidth = width - MARGIN.left - MARGIN.right;
  const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom;
  const band = plotWidth / Math.max(1, buckets.length);
  const barWidth = Math.min(44, band * 0.56);
  const y = (value: number) => MARGIN.top + plotHeight - (value / max) * plotHeight;
  const sum = buckets.reduce((acc, bucket) => acc + total(bucket), 0);
  const present = SERIES.filter((series) => series !== "other" || buckets.some((bucket) => bucket.other > 0));

  return (
    <section className="content-card ai-card ai-throughput" aria-labelledby={headingId}>
      <div className="ai-card-head">
        <h2 id={headingId}>{t("aiCenter.throughput.title")}</h2>
        <ul className="analytics-legend" aria-label={t("aiCenter.throughput.legend")}>
          {present.map((series) => (
            <li key={series}>
              <span className={`legend-swatch source-${series}`} aria-hidden="true" />
              {t(`aiCenter.throughput.${series}`)}
            </li>
          ))}
        </ul>
      </div>
      <div className="ai-throughput-plot" ref={box} role="img" aria-label={t("aiCenter.throughput.summary", { count: sum })}>
        <svg width={width} height={HEIGHT} viewBox={`0 0 ${width} ${HEIGHT}`} aria-hidden="true" focusable="false">
          <g className="chart-grid">
            {ticks(max).map((tick) => (
              <g key={tick}>
                <line x1={MARGIN.left} x2={width - MARGIN.right} y1={y(tick)} y2={y(tick)} className={tick === 0 ? "baseline" : undefined} />
                <text x={MARGIN.left - 6} y={y(tick) + 4} textAnchor="end">
                  {formatNumber(tick, i18n.language)}
                </text>
              </g>
            ))}
            {buckets.map((bucket, index) => (
              <text key={bucket.start} x={MARGIN.left + band * index + band / 2} y={HEIGHT - 8} textAnchor="middle">
                {time.format(new Date(bucket.start))}
              </text>
            ))}
          </g>
          {buckets.map((bucket, index) => {
            const x = MARGIN.left + band * index + (band - barWidth) / 2;
            let top = y(0);
            const parts = SERIES.map((series: Series) => {
              const value = bucket[series];
              if (!value) return null;
              const height = (value / max) * plotHeight;
              top -= height;
              // 2 px surface gap between stacked segments.
              return <rect key={series} className={`source-${series}`} x={x} y={top + 1} width={barWidth} height={Math.max(1, height - 2)} rx={3} />;
            });
            return (
              <g key={bucket.start}>
                {parts}
                <rect
                  className="chart-hit"
                  x={MARGIN.left + band * index}
                  y={MARGIN.top}
                  width={band}
                  height={plotHeight}
                  onPointerEnter={() => setActive(index)}
                  onPointerLeave={() => setActive(null)}
                />
              </g>
            );
          })}
        </svg>
        {active !== null && buckets[active] && (
          <div
            className={`chart-tooltip${active > buckets.length / 2 ? " left" : ""}`}
            style={{ left: MARGIN.left + band * active + band / 2 }}
            aria-hidden="true"
          >
            <b>
              {time.format(new Date(buckets[active].start))}–{time.format(new Date(new Date(buckets[active].start).getTime() + 600_000))}
            </b>
            {present.map((series) => (
              <span key={series}>
                <i className={`legend-swatch source-${series}`} /> {t(`aiCenter.throughput.${series}`)}: {buckets[active][series]}
              </span>
            ))}
          </div>
        )}
      </div>
      <details className="analytics-table-view">
        <summary>{t("aiCenter.throughput.table")}</summary>
        <table>
          <caption className="sr-only">{t("aiCenter.throughput.title")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("aiCenter.throughput.interval")}</th>
              {present.map((series) => (
                <th key={series} scope="col">
                  {t(`aiCenter.throughput.${series}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {buckets.map((bucket) => (
              <tr key={bucket.start}>
                <th scope="row">{time.format(new Date(bucket.start))}</th>
                {present.map((series) => (
                  <td key={series}>{bucket[series]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}
