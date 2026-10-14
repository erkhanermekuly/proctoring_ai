/**
 * Геометрия кругового навигатора разделов (components/SectionHub.tsx): угол каждого пункта на
 * кольце и целевой поворот «рулетки», при котором выбранный пункт встаёт под указатель сверху.
 * Углы в градусах; 0° — вправо, −90° — вверх (как в CSS rotate).
 */
export const HUB_TOP = -90;

/** Базовый угол пункта `index` из `count` равномерно по кольцу, первый — сверху. */
export function itemAngle(index: number, count: number): number {
  if (count <= 0) return HUB_TOP;
  return HUB_TOP + (index * 360) / count;
}

/** Приводит разницу углов к диапазону (−180°, 180°]. */
export function normalizeDelta(delta: number): number {
  let value = ((((delta + 180) % 360) + 360) % 360) - 180;
  if (value === -180) value = 180;
  return value;
}

/**
 * Поворот кольца, при котором пункт с углом `angle` окажется сверху: кратчайшая дуга плюс
 * `extraTurns` полных оборотов в ту же сторону — так кольцо раскручивается, как рулетка.
 */
export function spinTarget(current: number, angle: number, extraTurns = 2): number {
  const delta = normalizeDelta(HUB_TOP - angle - current);
  const direction = delta === 0 ? 1 : Math.sign(delta);
  return current + delta + direction * 360 * extraTurns;
}

/** Плавное замедление «рулетки»: быстрый старт и долгий хвост. */
export function easeOutQuart(t: number): number {
  const clamped = Math.min(1, Math.max(0, t));
  return 1 - (1 - clamped) ** 4;
}
