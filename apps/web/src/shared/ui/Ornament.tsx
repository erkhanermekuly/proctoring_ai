/**
 * Казахский орнамент (ою-өрнек) в современной трактовке.
 *
 * Подход: не мелкая «обойная» текстура, а крупная уверенная геометрия — мотивы сведены к чистым
 * линиям постоянной толщины на общей сетке, работают в большом масштабе и на градиенте көк → алтын.
 * Мотивы: қошқар мүйіз (бараньи рога — достаток), шаңырақ (купол юрты — единство), ботагөз
 * (глаз верблюжонка — оберег), су/ирек (вода — движение).
 *
 * Орнамент — декоративный слой: `aria-hidden`, без обработки событий, не влияет на доступные имена (ТЗ §27).
 */
import { useId, type CSSProperties } from 'react';

export type OrnamentMotif = 'koshkar' | 'botagoz' | 'su' | 'tuietaban' | 'tumar';

/** Пара рогов на стебле — базовый модуль қошқар мүйіз, вписанный в квадрат 100×100. */
const KOSHKAR_PAIR =
  'M50 98V58' +
  'M50 58C50 38 37 25 20 25 8 25 0 34 0 46c0 10 8 18 18 18 8 0 14-6 14-13 0-6-5-11-11-11' +
  'M50 58c0-20 13-33 30-33 12 0 20 9 20 21 0 10-8 18-18 18-8 0-14-6-14-13 0-6 5-11 11-11';

/** Одиночный завиток — для угловых акцентов и лент. */
const KOSHKAR_SINGLE = 'M4 92C4 46 30 14 70 14c17 0 28 12 28 27 0 13-10 23-23 23-10 0-17-7-17-16 0-7 5-13 12-13';

/** Ромб-оберег ботагөз с «зрачком». */
const BOTAGOZ = 'M50 4 96 50 50 96 4 50Z M50 26 74 50 50 74 26 50Z';

/** Меандр су (ирек) — ритм воды. */
const SU = 'M0 76h18V24h32v52h32V24h18';

/**
 * Тайлы для лент: у каждого мотива своя пропорция, чтобы узор не слипался в узкой полосе.
 * Геометрия совпадает с CSS-масками в `packages/ui/src/ornaments.css`.
 */
const MOTIF_TILE: Record<OrnamentMotif, { w: number; h: number; paths: string[]; stroke: number }> = {
  koshkar: {
    w: 72,
    h: 18,
    paths: [
      'M2 15C2 6 7 2 13 2c4.6 0 7.4 2.8 7.4 6.4 0 3.2-2.3 5.5-5.2 5.5-2.4 0-4.1-1.7-4.1-3.7 0-1.9 1.4-3.2 3.2-3.2',
      'M70 15C70 6 65 2 59 2c-4.6 0-7.4 2.8-7.4 6.4 0 3.2 2.3 5.5 5.2 5.5 2.4 0 4.1-1.7 4.1-3.7 0-1.9-1.4-3.2-3.2-3.2',
      'M36 3.6 41.4 9 36 14.4 30.6 9Z',
      'M0 16.6h72',
    ],
    stroke: 2.4,
  },
  botagoz: {
    w: 36,
    h: 18,
    paths: ['M18 2 27 9 18 16 9 9Z', 'M18 6.4 20.6 9 18 11.6 15.4 9Z'],
    stroke: 1.9,
  },
  su: { w: 64, h: 16, paths: ['M0 13h8V3h16v10h16V3h16v10h8'], stroke: 2.6 },
  tuietaban: {
    w: 48,
    h: 48,
    paths: [
      'M24 7c3.6 0 6 2.6 6 5.6S27.6 18 24 18s-6-2.4-6-5.4S20.4 7 24 7Z',
      'M24 30c3.6 0 6 2.6 6 5.6S27.6 41 24 41s-6-2.4-6-5.4S20.4 30 24 30Z',
      'M10.6 18.4c2.6-2.6 6-2.2 8 0 2 2.2 1.6 5.4-.9 7.9-2.6 2.5-5.9 2.2-7.9 0-2-2.2-1.8-5.3.8-7.9Z',
      'M37.4 18.4c-2.6-2.6-6-2.2-8 0-2 2.2-1.6 5.4.9 7.9 2.6 2.5 5.9 2.2 7.9 0 2-2.2 1.8-5.3-.8-7.9Z',
    ],
    stroke: 2,
  },
  tumar: { w: 36, h: 18, paths: ['M18 2.4 32.4 15.6H3.6Z', 'M18 7.6 25.6 14.6H10.4Z'], stroke: 1.9 },
};

/** Общий градиент көк → алтын для флагманских элементов. */
function OrnamentGradient({ id, vertical }: { id: string; vertical?: boolean }) {
  return (
    <linearGradient id={id} x1="0" y1="0" x2={vertical ? '0' : '1'} y2={vertical ? '1' : '1'}>
      <stop offset="0%" stopColor="var(--primary)" />
      <stop offset="55%" stopColor="var(--ornament)" />
      <stop offset="100%" stopColor="var(--gold)" />
    </linearGradient>
  );
}

/**
 * Розетка «күн» — восемь пар рогов вокруг ядра-ботагөз.
 * Главный графический символ платформы: логотип, hero-акцент, пустые состояния.
 */
export function KazRosette({
  size = 160,
  rays = 8,
  gradient = false,
  strokeWidth = 4,
  className = '',
  style,
  title,
}: {
  size?: number;
  rays?: number;
  gradient?: boolean;
  strokeWidth?: number;
  className?: string;
  style?: CSSProperties;
  title?: string;
}) {
  const uid = useId().replace(/:/g, '');
  const gid = `rosette-${uid}`;
  const stroke = gradient ? `url(#${gid})` : 'currentColor';
  const angles = Array.from({ length: rays }, (_, i) => (i * 360) / rays);
  return (
    <svg
      className={`kaz-rosette ${className}`}
      width={size}
      height={size}
      viewBox="0 0 200 200"
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : 'true'}
      aria-label={title}
      focusable="false"
      style={style}
    >
      {title && <title>{title}</title>}
      {gradient && (
        <defs>
          <OrnamentGradient id={gid} />
        </defs>
      )}
      <g fill="none" stroke={stroke} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
        {/* лучи — пары рогов, стеблем к центру */}
        {angles.map((deg) => (
          <g key={deg} transform={`rotate(${deg} 100 100) translate(100 100) scale(0.86) translate(-50 -98)`}>
            <path d={KOSHKAR_PAIR} />
          </g>
        ))}
        {/* ядро: ботагөз в круге */}
        <circle cx="100" cy="100" r="30" strokeWidth={strokeWidth * 0.85} />
        <path d="M100 78 122 100 100 122 78 100Z" strokeWidth={strokeWidth * 0.85} />
        <circle cx="100" cy="100" r="6" fill={stroke} stroke="none" />
      </g>
    </svg>
  );
}

/**
 * Шаңырақ — купол юрты: обод, крестовина и уыки, выходящие наружу.
 * Используется как индикатор загрузки (медленное вращение) и декоративный знак.
 */
export function Shanyrak({
  size = 40,
  className = '',
  spinning = false,
  gradient = false,
  title,
  style,
}: {
  size?: number;
  className?: string;
  spinning?: boolean;
  gradient?: boolean;
  title?: string;
  style?: CSSProperties;
}) {
  const uid = useId().replace(/:/g, '');
  const gid = `shanyrak-${uid}`;
  const stroke = gradient ? `url(#${gid})` : 'currentColor';
  const uyks = Array.from({ length: 12 }, (_, i) => i * 30);
  return (
    <svg
      className={`shanyrak ${spinning ? 'shanyrak--spin' : ''} ${className}`}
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
          <OrnamentGradient id={gid} />
        </defs>
      )}
      <g fill="none" stroke={stroke} strokeLinecap="round" strokeLinejoin="round">
        {/* уыки — жерди купола, выходящие за обод */}
        {uyks.map((deg) => (
          <path key={deg} d="M50 14V3" strokeWidth="4" transform={`rotate(${deg} 50 50)`} />
        ))}
        <circle cx="50" cy="50" r="30" strokeWidth="6" />
        <path d="M50 20v60M20 50h60" strokeWidth="4.5" />
        <circle cx="50" cy="50" r="12" strokeWidth="4" />
      </g>
    </svg>
  );
}

/**
 * Знак платформы: ромб-оберег ботагөз с рогами қошқар мүйіз внутри.
 * Два классических мотива в одной геометричной форме — читается от 24 px до баннера.
 */
export function KazMark({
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
  const gid = `mark-${uid}`;
  const stroke = gradient ? `url(#${gid})` : 'currentColor';
  return (
    <svg
      className={`kaz-mark ${className}`}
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
          <OrnamentGradient id={gid} />
        </defs>
      )}
      <g fill="none" stroke={stroke} strokeLinecap="round" strokeLinejoin="round">
        <path d="M50 5 95 50 50 95 5 50Z" strokeWidth="6" />
        <g transform="translate(50 76) scale(0.46) translate(-50 -84)">
          <path d={KOSHKAR_PAIR} strokeWidth="11" />
        </g>
      </g>
    </svg>
  );
}

/**
 * Половина золотой ленты (левая): наконечник-копьё, ромб ботагөз и вытянутая пара
 * қошқар мүйіз. Правая половина — зеркальная копия, поэтому геометрия описана один раз.
 * Система координат: viewBox 0 0 480 100, ось симметрии x = 240.
 */
const FRIEZE_HALF_FILL = [
  /* наконечник-копьё */
  'M6 54C34 52 60 50 80 45c12-3 20 3 26 9-6 6-14 12-26 9-20-5-46-7-74-9Z',
  /* ромб ботагөз на стыке копья и рогов */
  'M114 47 121 54 114 61 107 54Z',
];
const FRIEZE_HALF_STROKE: { d: string; w: number }[] = [
  /* верхний рог қошқар мүйіз со спиралью */
  { d: 'M130 54c18 0 26-9 34-20 9-13 27-17 38-8 10 8 8 23-4 27-9 3-17-3-16-11 1-6 7-9 13-6', w: 7 },
  /* нижний рог — поворотная симметрия относительно стебля */
  { d: 'M130 54c18 0 26 9 34 20 9 13 27 17 38 8 10-8 8-23-4-27-9-3-17 3-16 11 1 6 7 9 13 6', w: 7 },
  /* побеги к центральному цветку */
  { d: 'M216 54c7 0 12-4 15-9', w: 6 },
  { d: 'M216 54c7 0 12 4 15 9', w: 6 },
];
/** Центральный узел: қызғалдақ (тюльпан), пара рогов у основания и подвеска-ботагөз. */
const FRIEZE_CENTER_FILL = [
  'M240 2c-13 16-18 33 0 48 18-15 13-32 0-48Z',
  'M240 64 253 79 240 94 227 79Z M240 71 247 79 240 87 233 79Z',
];
const FRIEZE_CENTER_STROKE = [
  'M240 50c0 13-9 22-19 22-8 0-14-7-10-13 3-5 11-4 12 2',
  'M240 50c0 13 9 22 19 22 8 0 14-7 10-13-3-5-11-4-12 2',
];

/**
 * Золотая орнаментальная лента (алтын жиек) — парадный горизонтальный акцент.
 *
 * Композиция классического казахского фриза: от центра расходятся вытянутые пары
 * қошқар мүйіз, ось держит қызғалдақ с подвеской-ботагөз, края заканчиваются
 * копьевидными наконечниками. Рисуется целиком (не тайлится), поэтому симметрия
 * сохраняется на любой ширине; масштаб задаётся высотой.
 *
 * `tone="gold"` — металлический градиент для тёмных парадных панелей (экран входа);
 * `tone="current"` — одноцветная заливка `currentColor` для обычных блоков.
 */
export function OrnamentFrieze({
  height = 44,
  tone = 'gold',
  flip = false,
  opacity,
  className = '',
  style,
}: {
  height?: number;
  tone?: 'gold' | 'current';
  /** Отражение по вертикали — для ленты у нижнего края блока. */
  flip?: boolean;
  opacity?: number;
  className?: string;
  style?: CSSProperties;
}) {
  const uid = useId().replace(/:/g, '');
  const gid = `frieze-${uid}`;
  const paint = tone === 'gold' ? `url(#${gid})` : 'currentColor';
  return (
    <svg
      className={`orn-frieze ${flip ? 'orn-frieze--flip' : ''} ${className}`}
      viewBox="0 0 480 100"
      width="100%"
      height={height}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      focusable="false"
      style={{ opacity, ...style }}
    >
      {tone === 'gold' && (
        <defs>
          {/* полировка металла: блик — свет — тень, как на чеканке */}
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#f9ecbd" />
            <stop offset="20%" stopColor="#e6bd4d" />
            <stop offset="44%" stopColor="#fdf6d4" />
            <stop offset="60%" stopColor="#d59d27" />
            <stop offset="100%" stopColor="#9a6a14" />
          </linearGradient>
        </defs>
      )}
      <g fill={paint} stroke={paint} strokeLinecap="round" strokeLinejoin="round">
        {[0, 1].map((side) => (
          <g key={side} transform={side ? 'translate(480 0) scale(-1 1)' : undefined}>
            {FRIEZE_HALF_FILL.map((d) => (
              <path key={d} d={d} strokeWidth="1" />
            ))}
            {FRIEZE_HALF_STROKE.map((s) => (
              <path key={s.d} d={s.d} fill="none" strokeWidth={s.w} />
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

/**
 * Орнаментальная лента (фриз) — крупный ритм по краю блока.
 * Мотив повторяется в масштабе, заданном высотой, и не растягивается.
 */
export function OrnamentBand({
  motif = 'koshkar',
  height = 28,
  opacity,
  className = '',
  style,
  strokeWidth,
  gradient = false,
  fade = false,
}: {
  motif?: OrnamentMotif;
  height?: number;
  opacity?: number;
  className?: string;
  style?: CSSProperties;
  strokeWidth?: number;
  gradient?: boolean;
  /** Растворение по краям — лента не обрывается резко. */
  fade?: boolean;
}) {
  const tile = MOTIF_TILE[motif];
  const uid = useId().replace(/:/g, '');
  const pid = `band-${motif}-${uid}`;
  const gid = `bandg-${uid}`;
  const mid = `bandm-${uid}`;
  const scale = height / tile.h;
  // strokeWidth задаётся в пикселях, поэтому переводится в единицы тайла
  const sw = strokeWidth !== undefined ? strokeWidth / scale : tile.stroke;
  return (
    <svg
      className={`ornament-band ${className}`}
      aria-hidden="true"
      focusable="false"
      height={height}
      width="100%"
      style={{ opacity: opacity ?? 'var(--ornament-opacity-strong)', display: 'block', overflow: 'visible', ...style }}
    >
      <defs>
        <pattern id={pid} width={tile.w} height={tile.h} patternUnits="userSpaceOnUse" patternTransform={`scale(${scale})`}>
          <g fill="none" stroke={gradient ? `url(#${gid})` : 'currentColor'} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round">
            {tile.paths.map((d) => (
              <path key={d} d={d} />
            ))}
          </g>
        </pattern>
        {gradient && <OrnamentGradient id={gid} />}
        {fade && (
          <linearGradient id={mid} x1="0" x2="1">
            <stop offset="0%" stopColor="#000" stopOpacity="0" />
            <stop offset="18%" stopColor="#fff" stopOpacity="1" />
            <stop offset="82%" stopColor="#fff" stopOpacity="1" />
            <stop offset="100%" stopColor="#000" stopOpacity="0" />
          </linearGradient>
        )}
        {fade && (
          <mask id={`${mid}-mask`}>
            <rect width="100%" height={height} fill={`url(#${mid})`} />
          </mask>
        )}
      </defs>
      <rect width="100%" height={height} fill={`url(#${pid})`} mask={fade ? `url(#${mid}-mask)` : undefined} />
    </svg>
  );
}

/** Крупный угловой завиток — акцент карточек и модальных окон. */
export function OrnamentCorner({
  size = 96,
  position = 'top-left',
  className = '',
  strokeWidth = 4,
}: {
  size?: number;
  position?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
  className?: string;
  strokeWidth?: number;
}) {
  const rotate = { 'top-left': 0, 'top-right': 90, 'bottom-right': 180, 'bottom-left': 270 }[position];
  return (
    <svg className={`ornament-corner ornament-corner--${position} ${className}`} width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" transform={`rotate(${rotate} 50 50)`}>
        <path d={KOSHKAR_SINGLE} />
        <path d="M4 92h34" opacity="0.6" />
        <path d="M8 60c22 0 38-13 46-30" opacity="0.45" />
      </g>
    </svg>
  );
}

/** Разделитель: линия — ромб ботагөз — линия. */
export function OrnamentDivider({ className = '', label, strong = false }: { className?: string; label?: string; strong?: boolean }) {
  return (
    <div className={`orn-divider ${strong ? 'orn-divider--strong' : ''} ${className}`} role={label ? 'separator' : 'presentation'} aria-label={label}>
      <span className="orn-divider__line" />
      <svg width="64" height="20" viewBox="0 0 64 20" aria-hidden="true" focusable="false" className="orn-divider__mark">
        <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M32 3 42 10 32 17 22 10Z" />
          <path d="M32 7.2 35.8 10 32 12.8 28.2 10Z" fill="currentColor" stroke="none" opacity="0.85" />
          <path d="M2 10h14M48 10h14" opacity="0.7" />
        </g>
      </svg>
      <span className="orn-divider__line" />
    </div>
  );
}

/** Орнаментальная «печать» пустых состояний — розетка в круге. */
export function OrnamentSeal({ size = 132, className = '' }: { size?: number; className?: string }) {
  return <KazRosette size={size} rays={8} strokeWidth={3.4} className={`orn-seal ${className}`} />;
}

/**
 * Крупный фоновый акцент: половина розетки, выходящая за край блока.
 * Даёт «мощь» hero-панелям без визуального шума.
 */
export function OrnamentAccent({
  size = 460,
  position = 'right',
  className = '',
  style,
}: {
  size?: number;
  position?: 'right' | 'left';
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div className={`orn-accent orn-accent--${position} ${className}`} aria-hidden="true" style={style}>
      <KazRosette size={size} rays={12} strokeWidth={2.6} />
    </div>
  );
}

export const ORNAMENT_MOTIFS: OrnamentMotif[] = ['koshkar', 'botagoz', 'su', 'tuietaban', 'tumar'];
export const ORNAMENT_PATHS = { KOSHKAR_PAIR, KOSHKAR_SINGLE, BOTAGOZ, SU, FRIEZE_HALF_FILL, FRIEZE_CENTER_FILL };
