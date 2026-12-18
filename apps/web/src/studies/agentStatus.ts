interface State {
  id: string;
  counts: Record<string, number>;
  recent: { status: string }[];
  expired?: boolean;
  check?: { failure: string | null };
}

export function agentStatus(
  a: State,
  health?: { worker: string; model: string },
) {
  if (!health) return "unknown";
  if (a.expired) return "expired";
  const queued = ["A03", "A07", "A09"].includes(a.id);
  if (queued && health.worker !== "recent") return "workerDown";
  if ((queued || a.id === "A02") && health.model !== "ready")
    return "modelDown";
  if (a.counts.RUNNING) return "RUNNING";
  if (a.counts.QUEUED) return "QUEUED";
  if (a.check?.failure) return "checkFailed";
  const last = a.recent[0]?.status;
  if (last && !["OK", "FOUND"].includes(last)) return last;
  return last || a.check ? "available" : "idle";
}
