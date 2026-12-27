export const MONITORING_RATE_LIMIT_WINDOW_MS = 60_000;
export const MONITORING_RATE_LIMIT_MAX_REQUESTS = 120;

export type MonitoringRateLimitOptions = {
  windowMs?: number;
  maxRequests?: number;
  maxEntries?: number;
  now?: () => number;
};
export type MonitoringRateLimiter = ReturnType<typeof createMonitoringRateLimiter>;

export function createMonitoringRateLimiter(opts: MonitoringRateLimitOptions = {}) {
  const windowMs = opts.windowMs ?? MONITORING_RATE_LIMIT_WINDOW_MS;
  const maxRequests = opts.maxRequests ?? MONITORING_RATE_LIMIT_MAX_REQUESTS;
  const maxEntries = opts.maxEntries ?? 4_096;
  const now = opts.now ?? Date.now;
  const map = new Map<string, { start: number; count: number; lastReceivedAt: string }>();
  const prune = (t: number) => {
    for (const [k, v] of map) if (t - v.start >= windowMs) map.delete(k);
    while (map.size >= maxEntries) map.delete(map.keys().next().value as string);
  };

  return {
    consume(hookId: string): boolean {
      if (maxRequests <= 0) return false;
      const t = now();
      const cur = map.get(hookId);
      if (!cur || t - cur.start >= windowMs) {
        if (!cur && maxEntries > 0 && map.size >= maxEntries) prune(t);
        map.delete(hookId);
        if (maxEntries > 0)
          map.set(hookId, { start: t, count: 1, lastReceivedAt: new Date(t).toISOString() });
        return true;
      }
      if (cur.count >= maxRequests) return false;
      cur.count += 1;
      cur.lastReceivedAt = new Date(t).toISOString();
      return true;
    },
    lastReceivedAt: (hookId: string) => map.get(hookId)?.lastReceivedAt ?? null,
    snapshot(hookId: string) {
      const cur = map.get(hookId);
      if (!cur) return null;
      const current = now() - cur.start < windowMs;
      return { count: current ? cur.count : 0, current, lastReceivedAt: cur.lastReceivedAt };
    },
    reset: (hookId?: string) => (hookId === undefined ? map.clear() : void map.delete(hookId)),
    get size() {
      return map.size;
    },
  };
}
