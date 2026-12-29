export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${Number(v.toFixed(v >= 100 || i === 0 ? 0 : 1))} ${units[i]}`;
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleString();
}

/** "in 3d 4h" / "in 25m" / "expired" */
export function formatCountdown(targetMs: number, nowMs: number = Date.now()): string {
  const diff = targetMs - nowMs;
  if (diff <= 0) return "expired";
  const mins = Math.round(diff / 60_000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  if (days > 0) return `in ${days}d ${hours}h`;
  if (hours > 0) return `in ${hours}h ${mins % 60}m`;
  return `in ${Math.max(1, mins)}m`;
}

/** "expires in 3d 4h" / "never expires" (`null`: the owner is Pro). */
export function formatExpiry(expiresAt: number | null, nowMs: number = Date.now()): string {
  return expiresAt === null ? "never expires" : `expires ${formatCountdown(expiresAt, nowMs)}`;
}

export function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined) return "—";
  if (ms < 1) return `${(ms * 1000).toFixed(0)} µs`;
  if (ms < 1000) return `${ms.toFixed(1)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}
