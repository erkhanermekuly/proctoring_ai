interface EmptyStateProps {
  title?: string;
  text: string;
  compact?: boolean;
}

export function EmptyState({ title, text, compact = false }: EmptyStateProps) {
  if (compact) return <p className="empty">{text}</p>;
  return (
    <div className="empty-state">
      <div aria-hidden="true">◌</div>
      {title && <h3>{title}</h3>}
      <p>{text}</p>
    </div>
  );
}
