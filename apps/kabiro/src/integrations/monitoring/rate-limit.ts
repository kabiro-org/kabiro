export const MONITORING_RATE_LIMIT_WINDOW_MS = 60_000;
export const MONITORING_RATE_LIMIT_MAX_REQUESTS = 120;

export type MonitoringRateLimitOptions = {
  windowMs?: number;
  maxRequests?: number;
  maxEntries?: number;
  now?: () => number;
};
export type MonitoringRateLimiter = ReturnType<typeof createMonitoringRateLimiter>;

/** Bounded in-memory fixed-window webhook rate limiter keyed by `hookId`. */
export function createMonitoringRateLimiter(options: MonitoringRateLimitOptions = {}) {
  const windowMs = options.windowMs ?? MONITORING_RATE_LIMIT_WINDOW_MS;
  const maxRequests = options.maxRequests ?? MONITORING_RATE_LIMIT_MAX_REQUESTS;
  const maxEntries = options.maxEntries ?? 4_096;
  const now = options.now ?? Date.now;
  const windows = new Map<string, { windowStart: number; count: number; lastReceivedAt: string }>();

  const prune = (nowMs: number) => {
    for (const [k, v] of windows) if (nowMs - v.windowStart >= windowMs) windows.delete(k);
    while (windows.size >= maxEntries) {
      const oldest = windows.keys().next().value;
      if (oldest === undefined) break;
      windows.delete(oldest);
    }
  };
  const touch = (
    key: string,
    entry: { windowStart: number; count: number; lastReceivedAt: string },
  ) => {
    windows.delete(key);
    windows.set(key, entry);
  };

  return {
    consume(hookId: string): boolean {
      if (maxRequests <= 0) return false;
      const nowMs = now();
      const existing = windows.get(hookId);
      if (!existing || nowMs - existing.windowStart >= windowMs) {
        if (!existing && maxEntries > 0 && windows.size >= maxEntries) prune(nowMs);
        windows.delete(hookId);
        if (maxEntries > 0)
          windows.set(hookId, {
            windowStart: nowMs,
            count: 1,
            lastReceivedAt: new Date(nowMs).toISOString(),
          });
        return true;
      }
      if (existing.count >= maxRequests) {
        touch(hookId, existing);
        return false;
      }
      existing.count += 1;
      existing.lastReceivedAt = new Date(nowMs).toISOString();
      touch(hookId, existing);
      return true;
    },
    lastReceivedAt: (hookId: string) => windows.get(hookId)?.lastReceivedAt ?? null,
    snapshot(hookId: string) {
      const existing = windows.get(hookId);
      if (!existing) return null;
      const current = now() - existing.windowStart < windowMs;
      return {
        count: current ? existing.count : 0,
        current,
        lastReceivedAt: existing.lastReceivedAt,
      };
    },
    reset: (hookId?: string) =>
      hookId === undefined ? windows.clear() : void windows.delete(hookId),
    get size() {
      return windows.size;
    },
  };
}
