import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { Icon } from "../Icon";

interface UserActionsMenuProps {
  name: string;
  /** Plain buttons (they keep their own accessible names); a click closes the menu. */
  children: ReactNode;
}

/**
 * «⋯» disclosure with the account actions of one user. The panel is positioned `fixed` next to
 * the trigger so that the table's scroll container never clips it; Esc, a click outside, a
 * scroll of the trigger's container or choosing an action closes it, and focus returns to the trigger.
 */
export function UserActionsMenu({ name, children }: UserActionsMenuProps) {
  const { t } = useTranslation();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; right: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !trigger.current) return;
    const rect = trigger.current.getBoundingClientRect();
    const height = panel.current?.offsetHeight ?? 0;
    const below = rect.bottom + 6;
    const top = below + height > window.innerHeight - 8 ? Math.max(8, rect.top - 6 - height) : below;
    setPosition({ top, right: Math.max(8, window.innerWidth - rect.right) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    const close = (event: Event) => {
      const target = event.target as Node | null;
      if (event.type === "mousedown" && target && (panel.current?.contains(target) || trigger.current?.contains(target))) return;
      // Only a scroll that moves the trigger detaches the panel from it. A text field that loses
      // focus scrolls its own long text back: that must not close the menu that was just opened.
      if (event.type === "scroll" && target && !target.contains(trigger.current)) return;
      setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  return (
    <div className="ap-menu">
      <button
        ref={trigger}
        type="button"
        className="ap-menu-trigger"
        aria-label={t("adminUi.users.actionsFor", { name })}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="more" size={22} strokeWidth={3} />
      </button>
      {open && (
        <div
          ref={panel}
          id={panelId}
          className="ap-menu-panel"
          style={position ? { top: position.top, right: position.right } : { visibility: "hidden" }}
          onClick={(event) => {
            if ((event.target as HTMLElement).closest("button")) setOpen(false);
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}
