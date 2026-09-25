import type { ReactNode } from 'react';
import { OrnamentCorner, OrnamentSeal } from './Ornament';
import { Icon, type IconName } from './Icon';

export function Card({
  title,
  actions,
  children,
  className = '',
  tone,
  icon,
  ornament,
  footer,
  interactive,
  onClick,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  tone?: 'default' | 'warning' | 'danger' | 'success';
  icon?: IconName;
  /** Декоративный угловой завиток қошқар мүйіз — для акцентных панелей. */
  ornament?: boolean;
  footer?: ReactNode;
  interactive?: boolean;
  onClick?: () => void;
}) {
  return (
    <section
      className={`card ${tone ? `card--${tone}` : ''} ${interactive ? 'card--interactive' : ''} ${className}`}
      onClick={onClick}
      onKeyDown={onClick ? (e) => e.key === 'Enter' && onClick() : undefined}
      tabIndex={onClick ? 0 : undefined}
      role={onClick ? 'button' : undefined}
    >
      {ornament && <OrnamentCorner position="top-right" size={64} />}
      {(title || actions) && (
        <header className="card__head">
          {title && (
            <h2 className="card__title">
              {icon && <Icon name={icon} size={18} />}
              {title}
            </h2>
          )}
          {actions && <div className="card__actions">{actions}</div>}
        </header>
      )}
      <div className="card__body">{children}</div>
      {footer && <div className="card__foot">{footer}</div>}
    </section>
  );
}

export function PageHeader({ title, subtitle, actions, breadcrumbs }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; breadcrumbs?: ReactNode }) {
  return (
    <header className="page-header">
      <div className="flex-1">
        {breadcrumbs && <div className="breadcrumbs">{breadcrumbs}</div>}
        <h1>{title}</h1>
        {subtitle && <p className="muted" style={{ margin: 0 }}>{subtitle}</p>}
      </div>
      {actions && <div className="page-header__actions">{actions}</div>}
    </header>
  );
}

export function Stat({ label, value, tone, hint, icon }: { label: ReactNode; value: ReactNode; tone?: 'default' | 'warning' | 'danger' | 'success'; hint?: ReactNode; icon?: IconName }) {
  return (
    <div className={`stat ${tone ? `stat--${tone}` : ''}`}>
      <div className="stat__value">{value}</div>
      <div className="stat__label">
        {icon && <Icon name={icon} size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />}
        {label}
      </div>
      {hint && <div className="stat__hint">{hint}</div>}
    </div>
  );
}

/** Пустое состояние с орнаментальной печатью — вместо «голого» текста. */
export function EmptyState({ title, children, action }: { title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <OrnamentSeal size={96} />
      <div className="empty__title">{title}</div>
      {children && <div className="empty__body">{children}</div>}
      {action}
    </div>
  );
}

/** Панель-заголовок раздела: цветной градиент бренда, без орнаментальной текстуры. */
export function Hero({ title, lead, actions, children }: { title: ReactNode; lead?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <section className="hero">
      <div className="row between gap wrap top">
        <div className="flex-1">
          <h1>{title}</h1>
          {lead && <p className="hero__lead">{lead}</p>}
        </div>
        {actions && <div className="page-header__actions">{actions}</div>}
      </div>
      {children}
    </section>
  );
}
