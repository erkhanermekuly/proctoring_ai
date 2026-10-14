import { useId } from "react";

import { BOTA_KOZ_DOT, KOSHKAR_MUIZ } from "./motifs";

/**
 * Векторные орнаменты дизайн-системы «Өрнек». Все компоненты декоративные: скрыты от
 * вспомогательных технологий (aria-hidden) и не принимают события. Цвет — currentColor
 * (по умолчанию класс задаёт золото --ornament), толщина линий — в единицах viewBox.
 */

interface OrnamentProps {
  className?: string;
}

/**
 * Короткая орнаментальная линия под заголовком или между разделами: тонкая черта, по краям
 * которой пара рогов (қошқар мүйіз) обнимает центральный ботагөз.
 */
export function OrnRule({ className = "" }: OrnamentProps) {
  const bracket =
    "M70 12c7 0 10.5-2.6 10.5-6.5 0-2.6-2.2-3.7-3.8-2.5-1.6 1.2-1 3.2.8 3.6M70 12c7 0 10.5 2.6 10.5 6.5 0 2.6-2.2 3.7-3.8 2.5-1.6-1.2-1-3.2.8-3.6";
  return (
    <svg className={`orn-rule ${className}`.trim()} viewBox="0 0 200 24" preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2 12h66M132 12h66" />
        <path d={bracket} />
        <path d={bracket} transform="translate(200 0) scale(-1 1)" />
        <path d="M100 5.5 106.5 12 100 18.5 93.5 12z" />
      </g>
      <circle cx="100" cy="12" r="1.8" fill="currentColor" />
    </svg>
  );
}

/**
 * Лента: пары рогов на стеблях, между ними ботагөз. Повторяется по ширине (SVG-pattern),
 * высота задаётся классом .orn-frieze (36 px); `flip` переворачивает рога вниз.
 */
export function OrnFrieze({ className = "", flip = false }: OrnamentProps & { flip?: boolean }) {
  const id = `orn-frieze-${useId().replace(/:/g, "")}`;
  // Плитка 72×36 в CSS-пикселях (высота ленты — 36 px): пара рогов на стебле, ботагөз на стыке плиток.
  return (
    <svg className={`orn-frieze${flip ? " flip" : ""} ${className}`.trim()} aria-hidden="true" focusable="false">
      <defs>
        <pattern id={id} patternUnits="userSpaceOnUse" width="72" height="36">
          <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <g transform="translate(36 34) scale(0.36) translate(-50 -95)">
              <path d={KOSHKAR_MUIZ} strokeWidth="5" />
            </g>
            <path d="M0 26.5 5 31.5 0 36.5 -5 31.5zM72 26.5l5 5-5 5-5-5z" strokeWidth="1.6" />
            <path d="M9 34h17M46 34h17" strokeWidth="1.4" />
          </g>
          <circle cx="0" cy="31.5" r="1.3" fill="currentColor" />
          <circle cx="72" cy="31.5" r="1.3" fill="currentColor" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}

/**
 * Розетка «күн»: восемь пар рогов вокруг ботагөз, в тонком кольце. Пустые экраны,
 * загрузка (с классом spin — медленное вращение), парадная панель входа.
 */
export function OrnRosette({ size = 120, rays = 8, className = "" }: OrnamentProps & { size?: number; rays?: number }) {
  const angles = Array.from({ length: rays }, (_, index) => (index * 360) / rays);
  return (
    <svg className={`orn-rosette ${className}`.trim()} width={size} height={size} viewBox="0 0 200 200" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="100" cy="100" r="97" strokeWidth="1.6" />
        {angles.map((deg) => (
          <g key={deg} transform={`rotate(${deg} 100 100) translate(100 100) scale(0.78) translate(-50 -136)`}>
            <path d={KOSHKAR_MUIZ} />
          </g>
        ))}
        <circle cx="100" cy="100" r="30" strokeWidth="2.4" />
        <path d="M100 82 118 100 100 118 82 100z" strokeWidth="2.4" />
      </g>
      <circle cx="100" cy="100" r={BOTA_KOZ_DOT.r} fill="currentColor" />
    </svg>
  );
}

/** Ботагөз отдельно — маркер пустого состояния, маленькая «печать» в карточке результата. */
export function OrnDiamond({ size = 28, className = "" }: OrnamentProps & { size?: number }) {
  return (
    <svg className={`orn-diamond ${className}`.trim()} width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth="7" strokeLinejoin="round">
        <path d="M50 8 92 50 50 92 8 50z" />
        <path d="M50 34 66 50 50 66 34 50z" strokeWidth="6" />
      </g>
      <circle cx="50" cy="50" r="5" fill="currentColor" />
    </svg>
  );
}
