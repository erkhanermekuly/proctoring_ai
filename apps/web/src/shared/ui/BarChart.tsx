/** Простая столбчатая диаграмма на SVG без библиотек: тонкие столбцы, подписи, tooltip через <title>, скрытая таблица для screen reader. */
import { useTranslation } from 'react-i18next';
import './sharedLocales';

export interface BarDatum { label: string; value: number; color?: string; title?: string }

export function BarChart({ data, height = 180, ariaLabel, valueFormat, maxBarWidth = 36 }: { data: BarDatum[]; height?: number; ariaLabel: string; valueFormat?: (v: number) => string; maxBarWidth?: number }) {
  const { t } = useTranslation('shared');
  if (data.length === 0 || data.every((d) => d.value === 0)) return <p className="muted small">{t('chart.noData')}</p>;
  const fmt = valueFormat ?? ((v: number) => String(v));
  const slot = Math.max(28, Math.min(64, Math.floor(640 / data.length)));
  const barW = Math.min(maxBarWidth, slot - 8);
  const padL = 8;
  const padTop = 18;
  const padBottom = 28;
  const W = padL * 2 + slot * data.length;
  const H = height;
  const plotH = H - padTop - padBottom;
  const max = Math.max(...data.map((d) => d.value), 1);
  const baseY = padTop + plotH;
  return (
    <figure style={{ margin: 0 }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ maxWidth: W, display: 'block' }} role="img" aria-label={ariaLabel}>
        {[0.25, 0.5, 0.75, 1].map((g) => (
          <line key={g} x1={padL} x2={W - padL} y1={baseY - plotH * g} y2={baseY - plotH * g} stroke="var(--border)" strokeWidth={1} />
        ))}
        <line x1={padL} x2={W - padL} y1={baseY} y2={baseY} stroke="var(--muted)" strokeWidth={1} />
        {data.map((d, i) => {
          const h = (d.value / max) * plotH;
          const x = padL + slot * i + (slot - barW) / 2;
          const y = baseY - h;
          const r = Math.min(4, h);
          const path = h <= 0 ? '' : `M${x},${baseY} V${y + r} Q${x},${y} ${x + r},${y} H${x + barW - r} Q${x + barW},${y} ${x + barW},${y + r} V${baseY} Z`;
          return (
            <g key={d.label}>
              {path && <path d={path} fill={d.color ?? 'var(--info)'} />}
              <rect x={padL + slot * i} y={padTop} width={slot} height={plotH} fill="transparent">
                <title>{d.title ?? `${d.label}: ${fmt(d.value)}`}</title>
              </rect>
              {d.value > 0 && (
                <text x={x + barW / 2} y={y - 4} textAnchor="middle" fontSize={11} fill="var(--text)">
                  {fmt(d.value)}
                </text>
              )}
              <text x={x + barW / 2} y={H - 10} textAnchor="middle" fontSize={11} fill="var(--muted)">
                {d.label.length > 9 ? `${d.label.slice(0, 8)}…` : d.label}
              </text>
            </g>
          );
        })}
      </svg>
      <table className="sr-only">
        <caption>{t('chart.table')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('chart.label')}</th>
            <th scope="col">{t('chart.value')}</th>
          </tr>
        </thead>
        <tbody>
          {data.map((d) => (
            <tr key={d.label}>
              <td>{d.title ?? d.label}</td>
              <td>{fmt(d.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
