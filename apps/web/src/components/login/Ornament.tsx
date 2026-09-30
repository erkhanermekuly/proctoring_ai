import { useId } from "react";

/**
 * Казахский орнамент страницы входа (ою-өрнек, как на прежнем экране входа): розетка «күн» из
 * пар қошқар мүйіз вокруг ботагөз, золотая лента (алтын жиек) и знак платформы. Декоративный
 * слой: всё скрыто от screen reader (aria-hidden) и не принимает события.
 */

/** Пара рогов қошқар мүйіз на стебле, вписанная в квадрат 100×100. */
const KOSHKAR_PAIR =
  "M50 98V58" +
  "M50 58C50 38 37 25 20 25 8 25 0 34 0 46c0 10 8 18 18 18 8 0 14-6 14-13 0-6-5-11-11-11" +
  "M50 58c0-20 13-33 30-33 12 0 20 9 20 21 0 10-8 18-18 18-8 0-14-6-14-13 0-6 5-11 11-11";

export function KazRosette({ size = 124, rays = 8, strokeWidth = 4, className = "" }: { size?: number; rays?: number; strokeWidth?: number; className?: string }) {
  const angles = Array.from({ length: rays }, (_, index) => (index * 360) / rays);
  return (
    <svg className={`kaz-rosette ${className}`} width={size} height={size} viewBox="0 0 200 200" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
        {angles.map((deg) => (
          <g key={deg} transform={`rotate(${deg} 100 100) translate(100 100) scale(0.86) translate(-50 -98)`}>
            <path d={KOSHKAR_PAIR} />
          </g>
        ))}
        <circle cx="100" cy="100" r="30" strokeWidth={strokeWidth * 0.85} />
        <path d="M100 78 122 100 100 122 78 100Z" strokeWidth={strokeWidth * 0.85} />
        <circle cx="100" cy="100" r="6" fill="currentColor" stroke="none" />
      </g>
    </svg>
  );
}

/* Половина ленты (левая); правая — зеркальная копия. viewBox 0 0 480 100, ось x = 240. */
const FRIEZE_HALF_FILL = ["M6 54C34 52 60 50 80 45c12-3 20 3 26 9-6 6-14 12-26 9-20-5-46-7-74-9Z", "M114 47 121 54 114 61 107 54Z"];
const FRIEZE_HALF_STROKE = [
  { d: "M130 54c18 0 26-9 34-20 9-13 27-17 38-8 10 8 8 23-4 27-9 3-17-3-16-11 1-6 7-9 13-6", w: 7 },
  { d: "M130 54c18 0 26 9 34 20 9 13 27 17 38 8 10-8 8-23-4-27-9-3-17 3-16 11 1 6 7 9 13 6", w: 7 },
  { d: "M216 54c7 0 12-4 15-9", w: 6 },
  { d: "M216 54c7 0 12 4 15 9", w: 6 },
];
const FRIEZE_CENTER_FILL = ["M240 2c-13 16-18 33 0 48 18-15 13-32 0-48Z", "M240 64 253 79 240 94 227 79Z M240 71 247 79 240 87 233 79Z"];
const FRIEZE_CENTER_STROKE = ["M240 50c0 13-9 22-19 22-8 0-14-7-10-13 3-5 11-4 12 2", "M240 50c0 13 9 22 19 22 8 0 14-7 10-13-3-5-11-4-12 2"];

/** Золотая орнаментальная лента: пары рогов от центрального тюльпана к копьевидным краям. */
export function OrnamentFrieze({ height = 44, flip = false, className = "" }: { height?: number; flip?: boolean; className?: string }) {
  const gid = `frieze-${useId().replace(/:/g, "")}`;
  const paint = `url(#${gid})`;
  return (
    <svg
      className={`orn-frieze${flip ? " orn-frieze--flip" : ""} ${className}`}
      viewBox="0 0 480 100"
      width="100%"
      height={height}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#f9ecbd" />
          <stop offset="20%" stopColor="#e6bd4d" />
          <stop offset="44%" stopColor="#fdf6d4" />
          <stop offset="60%" stopColor="#d59d27" />
          <stop offset="100%" stopColor="#9a6a14" />
        </linearGradient>
      </defs>
      <g fill={paint} stroke={paint} strokeLinecap="round" strokeLinejoin="round">
        {[0, 1].map((side) => (
          <g key={side} transform={side ? "translate(480 0) scale(-1 1)" : undefined}>
            {FRIEZE_HALF_FILL.map((d) => (
              <path key={d} d={d} strokeWidth="1" />
            ))}
            {FRIEZE_HALF_STROKE.map((item) => (
              <path key={item.d} d={item.d} fill="none" strokeWidth={item.w} />
            ))}
          </g>
        ))}
        {FRIEZE_CENTER_FILL.map((d) => (
          <path key={d} d={d} strokeWidth="1" fillRule="evenodd" />
        ))}
        {FRIEZE_CENTER_STROKE.map((d) => (
          <path key={d} d={d} fill="none" strokeWidth="6.5" />
        ))}
      </g>
    </svg>
  );
}

/** Знак платформы: щит, рамка распознавания вокруг студента и узлы локального анализа. */
export function ShieldMark({ size = 34, className = "" }: { size?: number; className?: string }) {
  return (
    <svg className={`shield-mark ${className}`} width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <path d="M44 8 76 19v25c0 19-13 33-32 40C25 77 12 63 12 44V19Z" fill="none" stroke="currentColor" strokeWidth="7" strokeLinejoin="round" />
      <g fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" opacity="0.6">
        <path d="M26 36v-5a4 4 0 0 1 4-4h5" />
        <path d="M53 27h5a4 4 0 0 1 4 4v5" />
        <path d="M26 52v5a4 4 0 0 0 4 4h5" />
        <path d="M62 52v5a4 4 0 0 1-4 4h-5" />
      </g>
      <circle cx="44" cy="41" r="8.5" fill="currentColor" />
      <path d="M30 68c0-9 6-14 14-14s14 5 14 14Z" fill="currentColor" />
      <g fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M79 40h6v-8h4" />
        <path d="M79 47h10" />
        <path d="M79 54h6v8h4" />
      </g>
      <g fill="currentColor">
        <circle cx="92" cy="32" r="3.4" />
        <circle cx="92" cy="47" r="3.4" />
        <circle cx="92" cy="62" r="3.4" />
      </g>
    </svg>
  );
}
