import type { ReactNode } from "react";

import { Icon, type IconName } from "../Icon";

interface FaceResultProps {
  /** ok — identity confirmed (mint), warn — mismatch (amber), info — a staff member decides (indigo). */
  tone: "ok" | "warn" | "info";
  title: string;
  text: string;
  action?: ReactNode;
}

const ICONS: Record<FaceResultProps["tone"], IconName> = { ok: "shieldCheck", warn: "warning", info: "user" };

/** Result strip of the face comparison on the server: shown with an icon and words, not colour alone. */
export function FaceResult({ tone, title, text, action }: FaceResultProps) {
  return (
    <div className={`face-result ${tone}`} role="status">
      <span className="face-result-icon" aria-hidden="true">
        <Icon name={ICONS[tone]} size={26} strokeWidth={2} />
      </span>
      <div className="grow">
        <b>{title}</b>
        <p>{text}</p>
      </div>
      {action}
    </div>
  );
}
