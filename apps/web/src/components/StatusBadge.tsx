import { useTranslation } from "react-i18next";

import { Icon, type IconName } from "./Icon";

export type BadgeKind = "session" | "incident" | "severity" | "exam" | "plain";
export type BadgeTone = "neutral" | "info" | "success" | "warning" | "danger" | "muted";

interface StatusBadgeProps {
  kind: BadgeKind;
  value: string;
  tone?: BadgeTone;
}

const SESSION_TONES: Record<string, BadgeTone> = {
  CREATED: "neutral",
  SYSTEM_CHECK: "info",
  IDENTITY_CHECK: "info",
  READY: "info",
  IN_PROGRESS: "success",
  TEMP_OFFLINE: "warning",
  SUBMITTING: "info",
  COMPLETED: "muted",
  TERMINATED: "danger",
};

const INCIDENT_TONES: Record<string, BadgeTone> = {
  NEW: "info",
  AUTO_GROUPED: "info",
  NEEDS_REVIEW: "warning",
  CONFIRMED: "danger",
  REJECTED: "muted",
  INCONCLUSIVE: "neutral",
  APPEALED: "warning",
  RESOLVED: "muted",
};

const SEVERITY_TONES: Record<string, BadgeTone> = {
  low: "neutral",
  medium: "warning",
  high: "danger",
  technical: "muted",
};

const EXAM_TONES: Record<string, BadgeTone> = {
  DRAFT: "neutral",
  PUBLISHED: "success",
  ARCHIVED: "muted",
};

const ICONS: Record<BadgeTone, IconName> = {
  neutral: "circle",
  info: "clock",
  success: "check",
  warning: "warning",
  danger: "stop",
  muted: "minusCircle",
};

/** Status conveyed with text + icon shape, never colour alone. */
export function StatusBadge({ kind, value, tone }: StatusBadgeProps) {
  const { t } = useTranslation();
  let label = value;
  let resolvedTone: BadgeTone = tone ?? "neutral";
  switch (kind) {
    case "session":
      label = t(`sessionStatus.${value}`, { defaultValue: value });
      resolvedTone = tone ?? SESSION_TONES[value] ?? "neutral";
      break;
    case "incident":
      label = t(`incidentStatus.${value}`, { defaultValue: value });
      resolvedTone = tone ?? INCIDENT_TONES[value] ?? "neutral";
      break;
    case "severity":
      label = t(`severity.${value}`, { defaultValue: value });
      resolvedTone = tone ?? SEVERITY_TONES[value] ?? "neutral";
      break;
    case "exam":
      label = t(`examStatus.${value}`, { defaultValue: value });
      resolvedTone = tone ?? EXAM_TONES[value] ?? "neutral";
      break;
    default:
      break;
  }
  return (
    <span className={`badge ${resolvedTone}`}>
      <Icon name={ICONS[resolvedTone]} size={14} strokeWidth={2.2} /> {label}
    </span>
  );
}
