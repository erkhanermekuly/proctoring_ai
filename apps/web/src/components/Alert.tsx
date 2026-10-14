import type { ReactNode } from "react";

import { Icon, type IconName } from "./Icon";

type Tone = "error" | "success" | "info" | "warning";

interface AlertProps {
  tone: Tone;
  children: ReactNode;
  /** `alert` interrupts (errors); `status` is polite (progress, success). */
  live?: "alert" | "status";
  className?: string;
}

const ICONS: Record<Tone, IconName> = { error: "xCircle", success: "checkCircle", info: "info", warning: "warning" };

export function Alert({ tone, children, live, className }: AlertProps) {
  const role = live ?? (tone === "error" ? "alert" : "status");
  return (
    <div role={role} className={`alert ${tone}${className ? ` ${className}` : ""}`}>
      <span className="alert-icon" aria-hidden="true">
        <Icon name={ICONS[tone]} size={20} variant="fill" />
      </span>
      <div className="alert-body">{children}</div>
    </div>
  );
}
