import { useId } from "react";

/**
 * Сцена заставки «две руки»: слева — механическая рука (ИИ), справа — рука человека, между
 * кончиками пальцев загорается знак платформы «ботагөз». Векторная графика в линиях дизайн-
 * системы: көк для машины, золото для человека, глубокий көк фона. Декоративная (aria-hidden);
 * анимация задаётся классами в styles/intro.css (группы .hands-left, .hands-right, .hands-core).
 */

/* Силуэт кисти, указывающей влево (локальные координаты 0…420 × 0…300; запястье справа,
   большой палец сверху, остальные пальцы подобраны к ладони). */
const HAND =
  "M520 110C470 106 400 104 332 100 304 90 276 78 250 74 236 72 228 84 236 94 246 104 258 110 268 116 254 124 240 128 226 128 170 132 110 136 76 140 62 142 58 160 70 172 110 178 170 178 226 176 214 186 196 206 186 224 182 236 196 244 206 236 218 218 234 204 250 196 242 210 232 228 238 244 242 254 258 254 262 244 270 230 280 214 292 208 288 222 284 238 292 250 298 258 312 256 314 248 320 234 328 224 340 218 372 224 420 226 520 224Z";
/* Складки суставов и сухожилия руки человека. */
const HUMAN_LINES = "M152 136c-6 8-6 18 0 26M100 139c-4 7-4 16 0 24M262 96c-6 5-9 10-10 16M300 112c14 22 20 44 14 70M332 108c12 24 16 48 10 76M420 118c-6 30-6 60 0 98";
/* Механическая кисть: швы суставов, пластина тыльной стороны, манжета запястья. */
const ROBOT_LINES =
  "M150 133v46M100 137v40M226 128v48M204 198l18 16M240 216l18 14M292 226l16 12M296 112c30 20 36 60 22 98M352 102v122M376 104v120M352 164h24M440 106v118M464 106v118";
const ROBOT_JOINTS: Array<[number, number, number]> = [
  [238, 150, 8],
  [150, 154, 4],
  [100, 155, 3.5],
  [240, 186, 5],
  [274, 208, 5],
  [318, 222, 4],
  [304, 98, 5],
  [262, 92, 4],
  [364, 164, 4],
  [452, 166, 4],
];

export function HandsScene({ className = "" }: { className?: string }) {
  const id = useId().replace(/:/g, "");
  const gHuman = `hands-human-${id}`;
  const gRobot = `hands-robot-${id}`;
  const gCore = `hands-core-${id}`;
  const glow = `hands-glow-${id}`;
  const fade = `hands-fade-${id}`;
  const mask = `hands-mask-${id}`;
  return (
    <svg className={`hands-scene ${className}`.trim()} viewBox="0 0 1200 600" preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gHuman} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#3a2d12" />
          <stop offset="1" stopColor="#120e05" />
        </linearGradient>
        <linearGradient id={gRobot} x1="1" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#0c3d4a" />
          <stop offset="1" stopColor="#04171c" />
        </linearGradient>
        <radialGradient id={gCore} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#fdf3cf" />
          <stop offset="0.45" stopColor="#e9c96a" />
          <stop offset="1" stopColor="#c3952a" />
        </radialGradient>
        <linearGradient id={fade} gradientUnits="userSpaceOnUse" x1="400" y1="0" x2="520" y2="0">
          <stop offset="0" stopColor="#fff" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="540" height="320">
          <rect x="0" y="0" width="540" height="320" fill={`url(#${fade})`} />
        </mask>
        <filter id={glow} x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="6" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {/* Потоки света между руками: рисуются штрихом от кончиков пальцев к центру. */}
      <g className="hands-streams" fill="none" strokeLinecap="round" strokeWidth="2" filter={`url(#${glow})`}>
        <path className="stream stream-left" d="M250 236C380 246 500 270 584 290" stroke="#6dbfd0" />
        <path className="stream stream-left" d="M300 346C420 330 520 304 584 290" stroke="#35a3ba" />
        <path className="stream stream-right" d="M950 236C820 246 700 270 616 290" stroke="#e9c96a" />
        <path className="stream stream-right" d="M900 346C780 330 680 304 616 290" stroke="#d9b04a" />
      </g>

      {/* Механическая рука (слева, указывает вправо): зеркальный силуэт и сегменты. */}
      <g className="hands-left" transform="translate(624 140) scale(-1 1)" mask={`url(#${mask})`}>
        <path d={HAND} fill={`url(#${gRobot})`} stroke="#6dbfd0" strokeWidth="2" strokeLinejoin="round" filter={`url(#${glow})`} />
        <path d={ROBOT_LINES} fill="none" stroke="#35a3ba" strokeWidth="1.6" strokeLinecap="round" opacity="0.9" />
        {ROBOT_JOINTS.map(([cx, cy, r]) => (
          <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r={r} fill="#04171c" stroke="#6dbfd0" strokeWidth="1.5" />
        ))}
      </g>

      {/* Рука человека (справа, указывает влево). */}
      <g className="hands-right" transform="translate(576 140)" mask={`url(#${mask})`}>
        <path d={HAND} fill={`url(#${gHuman})`} stroke="#e9c96a" strokeWidth="2" strokeLinejoin="round" filter={`url(#${glow})`} />
        <path d={HUMAN_LINES} fill="none" stroke="#d9b04a" strokeWidth="1.4" strokeLinecap="round" opacity="0.75" />
      </g>

      {/* Знак платформы между пальцами: кольцо вспышки и ботагөз. */}
      <g className="hands-core" transform="translate(600 290)">
        <circle className="core-flash" r="34" fill="none" stroke="#fdf3cf" strokeWidth="2" />
        <circle className="core-halo" r="46" fill="#e9c96a" opacity="0.18" filter={`url(#${glow})`} />
        <g className="core-mark" fill="none" stroke={`url(#${gCore})`} strokeWidth="5" strokeLinejoin="round" strokeLinecap="round">
          <path d="M0-30 30 0 0 30-30 0z" />
          <path d="M0 0v-12c0-5-4-7-6-4-2 2.5.5 5 3 3.5" />
          <path d="M0 0v-12c0-5-4-7-6-4-2 2.5.5 5 3 3.5" transform="rotate(90)" />
          <path d="M0 0v-12c0-5-4-7-6-4-2 2.5.5 5 3 3.5" transform="rotate(180)" />
          <path d="M0 0v-12c0-5-4-7-6-4-2 2.5.5 5 3 3.5" transform="rotate(270)" />
          <circle r="5.5" fill={`url(#${gCore})`} stroke="none" />
        </g>
      </g>
    </svg>
  );
}
