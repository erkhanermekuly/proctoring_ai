import { useId, type CSSProperties } from 'react';

/**
 * Знак платформы Proctoring AI: щит (защита экзамена), лицо в рамке распознавания
 * (идентификация студента, ТЗ §12) и узлы схемы справа (локальный анализ в браузере, ТЗ §13).
 *
 * Рисуется одним цветом `currentColor`, поэтому корректен в светлой, тёмной и контрастной теме;
 * `gradient` включает фирменный переход синего для парадных мест (вход, MFA). Знак декоративен:
 * без `title` он скрыт от screen reader, с `title` доступен как изображение.
 */
export function BrandMark({
  size = 36,
  gradient = false,
  className = '',
  title,
  style,
}: {
  size?: number;
  gradient?: boolean;
  className?: string;
  title?: string;
  style?: CSSProperties;
}) {
  const uid = useId().replace(/:/g, '');
  const gid = `brand-${uid}`;
  const paint = gradient ? `url(#${gid})` : 'currentColor';
  return (
    <svg
      className={`brand-mark ${className}`}
      width={size}
      height={size}
      viewBox="0 0 100 100"
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : 'true'}
      aria-label={title}
      focusable="false"
      style={style}
    >
      {title && <title>{title}</title>}
      {gradient && (
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="var(--primary-line)" />
            <stop offset="100%" stopColor="var(--primary)" />
          </linearGradient>
        </defs>
      )}

      {/* щит */}
      <path
        d="M44 8 76 19v25c0 19-13 33-32 40C25 77 12 63 12 44V19Z"
        fill="none"
        stroke={paint}
        strokeWidth="7"
        strokeLinejoin="round"
      />

      {/* рамка распознавания: четыре уголка вокруг лица */}
      <g fill="none" stroke={paint} strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" opacity="0.6">
        <path d="M26 36v-5a4 4 0 0 1 4-4h5" />
        <path d="M53 27h5a4 4 0 0 1 4 4v5" />
        <path d="M26 52v5a4 4 0 0 0 4 4h5" />
        <path d="M62 52v5a4 4 0 0 1-4 4h-5" />
      </g>

      {/* силуэт студента */}
      <circle cx="44" cy="41" r="8.5" fill={paint} />
      <path d="M30 68c0-9 6-14 14-14s14 5 14 14Z" fill={paint} />

      {/* узлы локального анализа */}
      <g fill="none" stroke={paint} strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M79 40h6v-8h4" />
        <path d="M79 47h10" />
        <path d="M79 54h6v8h4" />
      </g>
      <g fill={paint}>
        <circle cx="92" cy="32" r="3.4" />
        <circle cx="92" cy="47" r="3.4" />
        <circle cx="92" cy="62" r="3.4" />
      </g>
    </svg>
  );
}
