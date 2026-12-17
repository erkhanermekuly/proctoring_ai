import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { User } from "../../api";
import { formatDate } from "../../lib/format";
import { PrintAccessCards } from "./AccessCards";

interface TemporaryPasswordDialogProps {
  user: User | null;
  password: string | null;
  /** Until when the password is valid (null — no limit). */
  expiresAt?: string | null;
  onClose: () => void;
}

/** Shows a generated temporary password exactly once (the server keeps only its hash). */
export function TemporaryPasswordDialog({ user, password, expiresAt = null, onClose }: TemporaryPasswordDialogProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [copied, setCopied] = useState(false);
  const open = user !== null && password !== null;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setCopied(false);
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const handleCancel = (event: Event) => {
      event.preventDefault();
      onClose();
    };
    dialog.addEventListener("cancel", handleCancel);
    return () => dialog.removeEventListener("cancel", handleCancel);
  }, [onClose]);

  const copy = async () => {
    if (!password) return;
    try {
      await navigator.clipboard.writeText(password);
      setCopied(true);
    } catch {
      /* clipboard unavailable: the password stays visible */
    }
  };

  return (
    <dialog ref={ref} className="dialog" aria-labelledby={titleId}>
      <h3 id={titleId}>{t("users.temporary.title")}</h3>
      {user && password && (
        <div className="dialog-body">
          <p>{t("users.temporary.text", { name: user.full_name, email: user.email })}</p>
          <p className="secret-row">
            <code className="temporary-password">{password}</code>
            <button type="button" className="secondary small" onClick={() => void copy()}>
              {copied ? t("users.temporary.copied") : t("users.temporary.copy")}
            </button>
          </p>
          <p className="muted">{t("users.temporary.once")}</p>
          {expiresAt && <p className="muted">{t("users.temporary.validUntil", { date: formatDate(expiresAt) })}</p>}
        </div>
      )}
      <div className="dialog-actions">
        {user && password && (
          <PrintAccessCards cards={[{ full_name: user.full_name, email: user.email, password }]} expiresAt={expiresAt} />
        )}
        <button type="button" className="btn btn-primary" onClick={onClose} autoFocus>
          {t("users.temporary.done")}
        </button>
      </div>
    </dialog>
  );
}
