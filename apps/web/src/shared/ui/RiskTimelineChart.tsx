/** График risk score во времени (ТЗ §15 temporal smoothing): score и technical_score, одна ось, tooltip при наведении. */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import './sharedLocales';
import { fmtTime } from '@/shared/utils/format';

export interface RiskPoint { at: string; score: number; technical_score?: number; raw_score?: number; level?: string }

export function RiskTimelineChart({ points, height = 200 }: { points: RiskPoint[]; height?: number }) {
  const { t } = useTranslation('shared');
  const [hover, setHover] = useState<number | null>(null);
  const W = 720;
  const H = height;
  const padL = 36;
  const padR = 12;
  const padT = 12;
  const padB = 26;
  const model = useMemo(() => {
    const pts = points.map((p) => ({ ...p, ms: new Date(p.at).getTime() })).filter((p) => Number.isFinite(p.ms)).sort((a, b) => a.ms - b.ms);
    const t0 = pts[0]?.ms ?? 0;
    const t1 = pts[pts.length - 1]?.ms ?? 1;
    const span = Math.max(1, t1 - t0);
    const x = (ms: number) => padL + ((ms - t0) / span) * (W - padL - padR);
    const y = (v: number) => padT + (1 - Math.max(0, Math.min(1, v))) * (H - padT - padB);
    return { pts, x, y, t0, t1 };
  }, [points, H]);
  if (model.pts.length === 0) return <p className="muted small">{t('chart.noData')}</p>;
  const { pts, x, y } = model;
  const line = (sel: (p: RiskPoint) => number) => pts.map((p) => `${x(p.ms).toFixed(1)},${y(sel(p)).toFixed(1)}`).join(' ');
  const hasTech = pts.some((p) => (p.technical_score ?? 0) > 0);
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestD = Infinity;
    pts.forEach((p, i) => {
      const d = Math.abs(x(p.ms) - px);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    setHover(best);
  };
  const hp = hover !== null ? pts[hover] : null;
  return (
    <figure style={{ margin: 0 }}>
      <div className="row gap wrap small" aria-hidden="true">
        <span className="row gap">
          <span style={{ width: 14, height: 3, background: 'var(--primary)', display: 'inline-block' }} /> {t('chart.score')}
        </span>
        {hasTech && (
          <span className="row gap">
            <span style={{ width: 14, height: 0, borderTop: '2px dashed var(--technical)', display: 'inline-block' }} /> {t('chart.technical')}
          </span>
        )}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ display: 'block' }} role="img" aria-label={t('chart.score')} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        {[0, 0.25, 0.5, 0.75, 1].map((g) => (
          <g key={g}>
            <line x1={padL} x2={W - padR} y1={y(g)} y2={y(g)} stroke="var(--border)" strokeWidth={1} />
            <text x={padL - 6} y={y(g) + 4} textAnchor="end" fontSize={11} fill="var(--muted)">
              {Math.round(g * 100)}%
            </text>
          </g>
        ))}
        <text x={padL} y={H - 8} fontSize={11} fill="var(--muted)">
          {fmtTime(pts[0]!.at)}
        </text>
        <text x={W - padR} y={H - 8} fontSize={11} fill="var(--muted)" textAnchor="end">
          {fmtTime(pts[pts.length - 1]!.at)}
        </text>
        {hasTech && <polyline points={line((p) => p.technical_score ?? 0)} fill="none" stroke="var(--technical)" strokeWidth={2} strokeDasharray="6 4" />}
        <polyline points={line((p) => p.score)} fill="none" stroke="var(--primary)" strokeWidth={2} strokeLinejoin="round" />
        {hp && (
          <g>
            <line x1={x(hp.ms)} x2={x(hp.ms)} y1={padT} y2={H - padB} stroke="var(--muted)" strokeWidth={1} strokeDasharray="3 3" />
            <circle cx={x(hp.ms)} cy={y(hp.score)} r={4} fill="var(--primary)" stroke="var(--surface)" strokeWidth={2} />
          </g>
        )}
      </svg>
      <div className="small muted" style={{ minHeight: '1.2em' }} aria-live="polite">
        {hp ? `${fmtTime(hp.at)} · ${t('chart.score')} ${Math.round(hp.score * 100)}%${hasTech ? ` · ${t('chart.technical')} ${Math.round((hp.technical_score ?? 0) * 100)}%` : ''}${hp.level ? ` · ${hp.level}` : ''}` : ' '}
      </div>
      <table className="sr-only">
        <caption>{t('chart.table')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('chart.time')}</th>
            <th scope="col">{t('chart.score')}</th>
            <th scope="col">{t('chart.technical')}</th>
          </tr>
        </thead>
        <tbody>
          {pts.map((p) => (
            <tr key={p.at}>
              <td>{fmtTime(p.at)}</td>
              <td>{Math.round(p.score * 100)}%</td>
              <td>{Math.round((p.technical_score ?? 0) * 100)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
