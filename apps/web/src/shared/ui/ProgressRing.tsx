/** Кольцевой индикатор: таймер экзамена, доля выполнения, качество сигнала. */
export function ProgressRing({
  value,
  size = 56,
  stroke = 5,
  tone = 'default',
  label,
  ariaLabel,
}: {
  value: number;
  size?: number;
  stroke?: number;
  tone?: 'default' | 'warning' | 'danger';
  label?: string;
  ariaLabel: string;
}) {
  const clamped = Math.max(0, Math.min(1, value));
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return (
    <div className={`progress-ring progress-ring--${tone}`} style={{ width: size, height: size }}>
      <svg width={size} height={size} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped * 100)} aria-label={ariaLabel}>
        <circle className="progress-ring__track" cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} />
        <circle
          className="progress-ring__value"
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - clamped)}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      {label && <span className="progress-ring__text">{label}</span>}
    </div>
  );
}

/** Линейный прогресс с доступным описанием. */
export function ProgressBar({ value, ariaLabel }: { value: number; ariaLabel: string }) {
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={ariaLabel}>
      <div className="progress__fill" style={{ width: `${pct}%` }} />
    </div>
  );
}
