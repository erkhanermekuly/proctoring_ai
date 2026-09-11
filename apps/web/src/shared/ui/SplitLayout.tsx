/**
 * Двухколоночный макет «основное + боковая панель»: на широких экранах — две колонки,
 * на узких колонки складываются в одну (ТЗ §27: интерфейс адаптивен, горизонтальной прокрутки нет).
 * Стили заданы локально через токены — без хардкода цветов.
 */
import type { CSSProperties, ReactNode } from 'react';

const CSS = `
.split-layout { display: grid; gap: var(--s-4); align-items: start; }
@media (min-width: 1000px) {
  .split-layout { grid-template-columns: minmax(0, 1fr) var(--split-side, 340px); }
  .split-layout--side-first { grid-template-columns: var(--split-side, 340px) minmax(0, 1fr); }
}
`;

export function SplitLayout({
  children,
  side,
  sideWidth = 340,
  sideFirst = false,
}: {
  /** Основная колонка. */
  children: ReactNode;
  /** Боковая колонка (панель фильтров, сводка). */
  side: ReactNode;
  sideWidth?: number;
  /** Боковая колонка слева от основной. */
  sideFirst?: boolean;
}) {
  return (
    <div className={`split-layout ${sideFirst ? 'split-layout--side-first' : ''}`} style={{ '--split-side': `${sideWidth}px` } as CSSProperties}>
      <style>{CSS}</style>
      {sideFirst ? (
        <>
          {side}
          {children}
        </>
      ) : (
        <>
          {children}
          {side}
        </>
      )}
    </div>
  );
}
