interface SparklineProps {
  values: (number | null)[];
  tone?: "indigo" | "mint" | "red";
  width?: number;
  height?: number;
}

/** Decorative trend line of a KPI tile (the value itself is always printed next to it). */
export function Sparkline({ values, tone = "indigo", width = 96, height = 36 }: SparklineProps) {
  const known = values.filter((value): value is number => value !== null);
  if (values.length < 2 || known.length < 2) return null;
  const min = Math.min(...known);
  const max = Math.max(...known);
  const span = max - min || 1;
  const step = (width - 4) / (values.length - 1);
  const segments: string[][] = [[]];
  values.forEach((value, index) => {
    if (value === null) {
      if (segments[segments.length - 1].length) segments.push([]);
      return;
    }
    const x = 2 + index * step;
    const y = max === min ? height / 2 : height - 3 - ((value - min) / span) * (height - 6);
    segments[segments.length - 1].push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  return (
    <svg className={`sparkline tone-${tone}`} width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
      {segments
        .filter((points) => points.length > 1)
        .map((points) => (
          <polyline key={points[0]} points={points.join(" ")} />
        ))}
    </svg>
  );
}
