/** Скелетоны загрузки: показывают форму будущего контента вместо пустого экрана. */
export function Skeleton({ variant = 'text', width, height, count = 1, className = '' }: { variant?: 'text' | 'title' | 'card' | 'row'; width?: string | number; height?: string | number; count?: number; className?: string }) {
  return (
    <div aria-hidden="true" className={className}>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className={`skeleton skeleton--${variant}`} style={{ width: width ?? (variant === 'text' && i === count - 1 && count > 1 ? '70%' : undefined), height }} />
      ))}
    </div>
  );
}

/** Скелетон таблицы: строки заданной высоты вместо спиннера при первой загрузке. */
export function TableSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="table-wrap" aria-hidden="true" style={{ padding: 12 }}>
      <Skeleton variant="row" count={rows} />
    </div>
  );
}

/** Скелетон сетки карточек. */
export function CardsSkeleton({ count = 3 }: { count?: number }) {
  return (
    <div className="grid grid--3" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="skeleton skeleton--card" />
      ))}
    </div>
  );
}
