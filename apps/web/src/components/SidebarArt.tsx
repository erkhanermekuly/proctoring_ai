/**
 * Декоративный «ИИ-портрет» в подвале бокового меню: голова из светящихся цепей с чипом «AI»
 * на лбу на тёмно-синем фоне (public/sidebar/ai-head.jpg — кадр заказчика 340 × 452). Подвал
 * меню становится тёмной сценой во всю ширину: светлый фон меню сверху плавно переходит в цвет
 * фона кадра, кадр прижат к нижней кромке. Поверх фото — живой слой SVG: пульсирующий чип,
 * вращающиеся кольца голографической платформы под головой, всплывающие частицы. Классы
 * .ai-head-* в styles/shell.css; при prefers-reduced-motion слой неподвижен.
 */

const PHOTO = "/sidebar/ai-head.jpg";
// Координаты в кадре 340 × 452: чип на лбу и центр платформы под головой.
const CHIP = { x: 112, y: 76, width: 92, height: 94 };
const BASE = { x: 172, y: 428 };
const MOTES: Array<[number, number, number, number]> = [
  // x, y, задержка (с), длительность (с)
  [62, 420, 0, 6.5],
  [120, 440, 1.1, 7.5],
  [205, 432, 2.3, 6],
  [262, 416, 0.6, 8],
  [300, 398, 3.1, 7],
  [92, 380, 4.2, 6.8],
  [240, 372, 1.8, 7.2],
  [160, 446, 3.6, 6.2],
];

export function SidebarArt() {
  return (
    <figure className="ai-head" aria-hidden="true">
      <div className="ai-head-frame">
        <img src={PHOTO} alt="" decoding="async" loading="lazy" draggable={false} />
        <svg className="ai-head-fx" viewBox="0 0 340 452" preserveAspectRatio="none" focusable="false">
        <defs>
          <radialGradient id="ai-head-chip-glow">
            <stop offset="0" stopColor="#e6f7ff" stopOpacity="0.85" />
            <stop offset="0.45" stopColor="#8fd4ff" stopOpacity="0.35" />
            <stop offset="1" stopColor="#4aa8ff" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="ai-head-base-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0" stopColor="#bfe9ff" stopOpacity="0.7" />
            <stop offset="0.5" stopColor="#5fb8ff" stopOpacity="0.25" />
            <stop offset="1" stopColor="#2f7fe0" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Сияние платформы и её кольца */}
        <ellipse className="ai-head-base" cx={BASE.x} cy={BASE.y} rx="150" ry="34" fill="url(#ai-head-base-glow)" />
        <g fill="none" strokeLinecap="round">
          <ellipse cx={BASE.x} cy={BASE.y} rx="146" ry="30" stroke="#9fd6ff" strokeOpacity="0.35" strokeWidth="0.8" />
          <ellipse className="ai-head-ring" cx={BASE.x} cy={BASE.y} rx="124" ry="25" stroke="#cdeeff" strokeOpacity="0.9" strokeWidth="1.4" pathLength={100} strokeDasharray="7 5" />
          <ellipse className="ai-head-ring reverse" cx={BASE.x} cy={BASE.y} rx="96" ry="19" stroke="#8fd4ff" strokeOpacity="0.8" strokeWidth="1.1" pathLength={100} strokeDasharray="2 3" />
          <ellipse className="ai-head-ring slow" cx={BASE.x} cy={BASE.y} rx="70" ry="13" stroke="#ffffff" strokeOpacity="0.95" strokeWidth="1.6" pathLength={100} strokeDasharray="22 78" />
        </g>

        {/* Частицы, поднимающиеся от платформы вдоль головы */}
        {MOTES.map(([x, y, delay, duration]) => (
          <circle key={`${x}-${y}`} className="ai-head-mote" style={{ animationDelay: `${delay}s`, animationDuration: `${duration}s` }} cx={x} cy={y} r="1.6" fill="#dff4ff" />
        ))}

        {/* Пульс чипа «AI» на лбу */}
        <rect className="ai-head-chip" x={CHIP.x - 30} y={CHIP.y - 30} width={CHIP.width + 60} height={CHIP.height + 60} rx="40" fill="url(#ai-head-chip-glow)" />
        <rect className="ai-head-chip-edge" x={CHIP.x} y={CHIP.y} width={CHIP.width} height={CHIP.height} rx="12" fill="none" stroke="#e6f7ff" strokeWidth="1.2" />

        </svg>
      </div>
    </figure>
  );
}
