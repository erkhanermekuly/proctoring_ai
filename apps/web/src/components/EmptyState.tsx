import { Icon } from "./Icon";

interface EmptyStateProps {
  title?: string;
  text: string;
  compact?: boolean;
}

/** Пустое состояние в духе Carbon: нейтральная пиктограмма, заголовок и пояснение слева. */
export function EmptyState({ title, text, compact = false }: EmptyStateProps) {
  if (compact) return <p className="empty">{text}</p>;
  return (
    <div className="empty-state">
      <Icon name="info" size={40} className="empty-state-art" />
      {title && <h3>{title}</h3>}
      <p>{text}</p>
    </div>
  );
}
