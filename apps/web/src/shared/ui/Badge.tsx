import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'technical';

export function Badge({ tone = 'neutral', children, title, dot, pulse }: { tone?: BadgeTone; children: ReactNode; title?: string; dot?: boolean; pulse?: boolean }) {
  return (
    <span className={`badge badge--${tone} ${pulse ? 'badge--pulse' : ''}`} title={title}>
      {dot && <span className="badge__dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function severityTone(sev: string | null | undefined, technical?: boolean): BadgeTone {
  if (technical) return 'technical';
  if (sev === 'high') return 'danger';
  if (sev === 'medium') return 'warning';
  if (sev === 'low') return 'info';
  return 'neutral';
}

export function statusTone(status: string): BadgeTone {
  if (['COMPLETED', 'CONFIRMED', 'VERIFIED', 'PUBLISHED', 'ACCEPTED', 'GRADED', 'RESOLVED', 'AUTO_GRADED', 'ok', 'done'].includes(status)) return 'success';
  if (['TERMINATED', 'FAILED', 'REJECTED', 'DELETED', 'error', 'failed'].includes(status)) return 'danger';
  if (['TEMP_OFFLINE', 'NEEDS_REVIEW', 'PENDING_MANUAL', 'RETRY', 'INCONCLUSIVE', 'APPEALED', 'UNDER_REVIEW', 'queued', 'running'].includes(status)) return 'warning';
  if (['IN_PROGRESS', 'READY', 'SUBMITTED', 'NEW', 'AUTO_GROUPED', 'UPLOADED'].includes(status)) return 'info';
  return 'neutral';
}
