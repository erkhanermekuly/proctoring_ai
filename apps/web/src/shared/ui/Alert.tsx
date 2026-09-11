import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

const ICONS: Record<string, IconName> = { info: 'info', success: 'success', warning: 'warning', error: 'error' };

export function Alert({ kind = 'info', title, children, onClose }: { kind?: 'info' | 'success' | 'warning' | 'error'; title?: string; children?: ReactNode; onClose?: () => void }) {
  return (
    <div className={`alert alert--${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      <Icon name={ICONS[kind] ?? 'info'} className="alert__icon" />
      <div className="alert__body">
        {title && <div className="alert__title">{title}</div>}
        {children && <div className="alert__text">{children}</div>}
      </div>
      {onClose && (
        <button type="button" className="alert__close" onClick={onClose} aria-label="×">
          ×
        </button>
      )}
    </div>
  );
}
