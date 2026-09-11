import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

export function Modal({ open, title, onClose, children, footer, size = 'md' }: { open: boolean; title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; size?: 'sm' | 'md' | 'lg' }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    const first = ref.current?.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    first?.focus();
    // страница под окном не прокручивается; вложенные окна (подтверждение внутри карточки) считаются
    const body = document.body;
    const depth = Number(body.dataset.modalDepth ?? '0') + 1;
    body.dataset.modalDepth = String(depth);
    body.classList.add('modal-open');
    return () => {
      document.removeEventListener('keydown', onKey);
      const left = Number(body.dataset.modalDepth ?? '1') - 1;
      body.dataset.modalDepth = String(left);
      if (left <= 0) body.classList.remove('modal-open');
    };
  }, [open, onClose]);
  if (!open) return null;
  // Портал в <body>: окно не должно зависеть от предков. Внутри контента у предка может оказаться
  // transform или анимация трансформации — тогда position: fixed считается от него, а не от окна
  // браузера, и модалка центрируется посреди длинной страницы, уезжая за край экрана.
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal modal--${size}`} role="dialog" aria-modal="true" aria-labelledby="modal-title" ref={ref}>
        <div className="modal__head">
          <h2 id="modal-title">{title}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t('a11y.closeDialog')}>
            ×
          </button>
        </div>
        <div className="modal__body">{children}</div>
        {footer && <div className="modal__foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
