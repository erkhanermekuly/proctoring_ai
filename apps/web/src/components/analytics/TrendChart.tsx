import { useId, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";

import { intlLocale } from "../../i18n";
import { formatNumber } from "../../lib/format";
import { niceMax, ticks, useElementWidth } from "./chart";
import { parseDay } from "./period";
import type { OverviewWeek } from "./types";

const HEIGHT = 240;
const MARGIN = { top: 18, right: 20, bottom: 30, left: 40 };

type SeriesKey = "ai_flags_per_100" | "violations_per_100";
const SERIES: readonly { key: SeriesKey; className: string }[] = [
  { key: "ai_flags_per_100", className: "series-ai" },
  { key: "violations_per_100", className: "series-vio" },
];

function pathOf(points: ([number, number] | null)[]): string {
  let path = "";
  let open = false;
  for (const point of points) {
    if (point === null) {
      open = false;
      continue;
    }
    path += `${open ? "L" : "M"}${point[0].toFixed(1)} ${point[1].toFixed(1)}`;
    open = true;
  }
  return path;
}

/** Weekly AI flags and confirmed violations per 100 attempts: one axis, hover, table view. */
export function TrendChart({ weeks }: { weeks: OverviewWeek[] }) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const gradientId = `trend-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [box, width] = useElementWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const number = (value: number) => formatNumber(Math.round(value * 10) / 10, i18n.language);
  const shortDate = new Intl.DateTimeFormat(intlLocale(i18n.language), { day: "numeric", month: "short" });
  const label = (week: OverviewWeek) => shortDate.format(parseDay(week.week_start));

  const values = weeks.flatMap((week) => SERIES.map((series) => week[series.key] ?? 0));
  const max = niceMax(Math.max(0, ...values), 1);
  const plotWidth = width - MARGIN.left - MARGIN.right;
  const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom;
  const x = (index: number) => MARGIN.left + (weeks.length > 1 ? (index / (weeks.length - 1)) * plotWidth : plotWidth / 2);
  const y = (value: number) => MARGIN.top + plotHeight - (value / max) * plotHeight;
  const points = (key: SeriesKey) => weeks.map((week, index) => (week[key] === null ? null : ([x(index), y(week[key] ?? 0)] as [number, number])));
  const hasData = weeks.some((week) => week.attempts > 0);
  const labelEvery = Math.max(1, Math.ceil(weeks.length / Math.max(2, Math.floor(plotWidth / 72))));

  const pick = (event: PointerEvent<SVGRectElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const relative = (event.clientX - rect.left) / rect.width;
    setActive(Math.max(0, Math.min(weeks.length - 1, Math.round(relative * (weeks.length - 1)))));
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const step = event.key === "ArrowLeft" ? -1 : 1;
    setActive((current) => Math.max(0, Math.min(weeks.length - 1, (current ?? weeks.length - 1) + step)));
  };

  // Direct labels on the last known point of each series; the lower one moves down on overlap.
  const lastLabels = SERIES.map((series) => {
    for (let index = weeks.length - 1; index >= 0; index -= 1) {
      const value = weeks[index][series.key];
      if (value !== null) return { series, index, value, top: y(value) };
    }
    return null;
  });
  if (lastLabels[0] && lastLabels[1] && Math.abs(lastLabels[0].top - lastLabels[1].top) < 16) {
    const lower = lastLabels[0].top >= lastLabels[1].top ? lastLabels[0] : lastLabels[1];
    lower.top += 16 - Math.abs(lastLabels[0].top - lastLabels[1].top);
  }

  const activeWeek = active === null ? null : weeks[active];
  const summary = hasData
    ? t("analytics.trend.summary", {
        weeks: weeks.length,
        ai: number(Math.max(...weeks.map((week) => week.ai_flags_per_100 ?? 0))),
        vio: number(Math.max(...weeks.map((week) => week.violations_per_100 ?? 0))),
      })
    : t("analytics.trend.empty");

  return (
    <section className="content-card analytics-card analytics-trend" aria-labelledby={headingId}>
      <div className="analytics-card-head">
        <h2 id={headingId}>{t("analytics.trend.title")}</h2>
        <ul className="analytics-legend" aria-label={t("analytics.trend.legend")}>
          <li>
            <span className="legend-line series-ai" aria-hidden="true" />
            {t("analytics.trend.ai")}
          </li>
          <li>
            <span className="legend-line series-vio" aria-hidden="true" />
            {t("analytics.trend.violations")}
          </li>
        </ul>
      </div>
      <div
        className="trend-plot"
        ref={box}
        tabIndex={hasData ? 0 : -1}
        role="img"
        aria-label={summary}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
      >
        <svg width={width} height={HEIGHT} viewBox={`0 0 ${width} ${HEIGHT}`} aria-hidden="true" focusable="false">
          <defs>
            <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="#4F5BFF" stopOpacity="0.2" />
              <stop offset="1" stopColor="#4F5BFF" stopOpacity="0" />
            </linearGradient>
          </defs>
          <g className="chart-grid">
            {ticks(max).map((tick) => (
              <g key={tick}>
                <line x1={MARGIN.left} x2={width - MARGIN.right} y1={y(tick)} y2={y(tick)} className={tick === 0 ? "baseline" : undefined} />
                <text x={MARGIN.left - 8} y={y(tick) + 4} textAnchor="end">
                  {number(tick)}
                </text>
              </g>
            ))}
            {weeks.map((week, index) =>
              index % labelEvery === 0 || index === weeks.length - 1 ? (
                <text key={week.week_start} x={x(index)} y={HEIGHT - 8} textAnchor={index === 0 ? "start" : index === weeks.length - 1 ? "end" : "middle"}>
                  {label(week)}
                </text>
              ) : null,
            )}
          </g>
          {hasData && (
            <>
              {(() => {
                const aiPoints = points("ai_flags_per_100").filter((point): point is [number, number] => point !== null);
                if (aiPoints.length < 2) return null;
                const baseline = y(0);
                const area = `M${aiPoints[0][0]} ${baseline}${aiPoints.map((point) => `L${point[0]} ${point[1]}`).join("")}L${aiPoints[aiPoints.length - 1][0]} ${baseline}Z`;
                return <path d={area} fill={`url(#${gradientId})`} />;
              })()}
              {SERIES.map((series) => (
                <g key={series.key} className={`chart-series ${series.className}`}>
                  <path d={pathOf(points(series.key))} />
                  {points(series.key).map((point, index) =>
                    point && (weeks.length < 20 || index === active) ? (
                      <circle key={weeks[index].week_start} cx={point[0]} cy={point[1]} r={index === active ? 5 : 3.5} />
                    ) : null,
                  )}
                </g>
              ))}
              {lastLabels.map((item) =>
                item ? (
                  <text key={item.series.key} className={`chart-direct ${item.series.className}`} x={x(item.index) - 8} y={item.top - 8} textAnchor="end">
                    {number(item.value)}
                  </text>
                ) : null,
              )}
              {active !== null && <line className="chart-crosshair" x1={x(active)} x2={x(active)} y1={MARGIN.top} y2={MARGIN.top + plotHeight} />}
              <rect
                className="chart-hit"
                x={MARGIN.left - 10}
                y={MARGIN.top}
                width={plotWidth + 20}
                height={plotHeight}
                onPointerMove={pick}
                onPointerDown={pick}
                onPointerLeave={() => setActive(null)}
              />
            </>
          )}
        </svg>
        {!hasData && <p className="trend-empty">{t("analytics.trend.empty")}</p>}
        {activeWeek && active !== null && (
          <div className={`chart-tooltip${x(active) > width * 0.6 ? " left" : ""}`} style={{ left: x(active) }} aria-hidden="true">
            <b>{t("analytics.trend.weekOf", { date: label(activeWeek) })}</b>
            <span>
              <i className="legend-line series-ai" /> {t("analytics.trend.ai")}:{" "}
              {activeWeek.ai_flags_per_100 === null ? "—" : number(activeWeek.ai_flags_per_100)}
            </span>
            <span>
              <i className="legend-line series-vio" /> {t("analytics.trend.violations")}:{" "}
              {activeWeek.violations_per_100 === null ? "—" : number(activeWeek.violations_per_100)}
            </span>
            <span className="muted">{t("analytics.trend.attempts", { count: activeWeek.attempts })}</span>
          </div>
        )}
      </div>
      <details className="analytics-table-view">
        <summary>{t("analytics.trend.table")}</summary>
        <div className="table-scroll">
          <table>
            <caption className="sr-only">{t("analytics.trend.title")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("analytics.trend.week")}</th>
                <th scope="col">{t("analytics.kpi.attempts")}</th>
                <th scope="col">{t("analytics.trend.ai")}</th>
                <th scope="col">{t("analytics.trend.violations")}</th>
              </tr>
            </thead>
            <tbody>
              {weeks.map((week) => (
                <tr key={week.week_start}>
                  <th scope="row">{label(week)}</th>
                  <td>{week.attempts}</td>
                  <td>{week.ai_flags_per_100 === null ? "—" : number(week.ai_flags_per_100)}</td>
                  <td>{week.violations_per_100 === null ? "—" : number(week.violations_per_100)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
