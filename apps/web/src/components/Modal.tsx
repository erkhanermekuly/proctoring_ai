import { useEffect, useId, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { Icon } from "./Icon";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  /** Visible heading; without it the content provides its own heading and `label` names the dialog. */
  title?: string;
  label?: string;
  footer?: ReactNode;
  /** A click on the backdrop closes the dialog (reading content; never forms with unsaved input). */
  closeOnBackdrop?: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * Large modal on the native `<dialog>`: the browser keeps focus inside and Esc closes it. The
 * dialog is rendered into `document.body`, so a form inside is never nested in the page's form,
 * and its submit events stop here instead of bubbling to that form through the React tree.
 * While closed nothing is rendered: the content starts fresh on every opening.
 */
export function Modal(props: ModalProps) {
  if (!props.open || typeof document === "undefined") return null;
  return createPortal(<ModalDialog {...props} />, document.body);
}

function ModalDialog({ onClose, title, label, footer, closeOnBackdrop = false, className, children }: ModalProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return undefined;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    // Фокус — на заголовок: скринридер начинает чтение с него, а Tab ведёт к содержимому.
    dialog.querySelector<HTMLElement>("[data-modal-focus], h2, h3")?.focus();
    const handleCancel = (event: Event) => {
      event.preventDefault();
      closeRef.current();
    };
    dialog.addEventListener("cancel", handleCancel);
    return () => {
      dialog.removeEventListener("cancel", handleCancel);
      if (dialog.open) dialog.close();
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  const onBackdrop = (event: MouseEvent<HTMLDialogElement>) => {
    // Содержимое занимает всю площадь окна, поэтому сам <dialog> — цель клика только снаружи.
    if (closeOnBackdrop && event.target === event.currentTarget) onClose();
  };

  return (
    <dialog
      ref={ref}
      className={`dialog modal${className ? ` ${className}` : ""}`}
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : label}
      onClick={onBackdrop}
      onSubmit={(event) => event.stopPropagation()}
    >
      <div className="modal-inner">
        {title && (
          <header className="modal-header">
            <h2 id={titleId} tabIndex={-1}>
              {title}
            </h2>
            <button type="button" className="icon-button" onClick={onClose} aria-label={t("common.close")} title={t("common.close")}>
              <Icon name="close" size={18} />
            </button>
          </header>
        )}
        <div className="modal-body">{children}</div>
        {footer && <div className="dialog-actions modal-footer">{footer}</div>}
      </div>
    </dialog>
  );
}
