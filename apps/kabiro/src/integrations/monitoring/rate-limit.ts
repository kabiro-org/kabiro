export const MONITORING_RATE_LIMIT_WINDOW_MS = 60_000;
export const MONITORING_RATE_LIMIT_MAX_REQUESTS = 120;
const MONITORING_RATE_LIMIT_MAX_ENTRIES = 4_096;

export type MonitoringRateLimitOptions = {
  windowMs?: number;
  maxRequests?: number;
  maxEntries?: number;
  now?: () => number;
};

type WindowEntry = {
  windowStart: number;
  count: number;
  lastReceivedAt: string;
};

export type MonitoringRateLimiter = ReturnType<typeof createMonitoringRateLimiter>;

/**
 * Bounded in-memory fixed-window webhook rate limiter keyed by `hookId`.
 * Preserves the 120 requests / 1 minute limit per hook without writing to PostgreSQL on every webhook.
 */
export function createMonitoringRateLimiter(options: MonitoringRateLimitOptions = {}) {
  const windowMs = options.windowMs ?? MONITORING_RATE_LIMIT_WINDOW_MS;
  const maxRequests = options.maxRequests ?? MONITORING_RATE_LIMIT_MAX_REQUESTS;
  const maxEntries = options.maxEntries ?? MONITORING_RATE_LIMIT_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const windows = new Map<string, WindowEntry>();

  function pruneExpired(nowMs: number) {
    for (const [key, entry] of windows) {
      if (nowMs - entry.windowStart >= windowMs) {
        windows.delete(key);
      }
    }
    while (windows.size >= maxEntries) {
      const oldest = windows.keys().next().value;
      if (oldest === undefined) break;
      windows.delete(oldest);
    }
  }

  return {
    consume(hookId: string): boolean {
      if (maxRequests <= 0) return false;
      const nowMs = now();
      const existing = windows.get(hookId);
      if (!existing || nowMs - existing.windowStart >= windowMs) {
        if (!existing && maxEntries > 0 && windows.size >= maxEntries) {
          pruneExpired(nowMs);
        }
        windows.delete(hookId);
        if (maxEntries > 0) {
          windows.set(hookId, {
            windowStart: nowMs,
            count: 1,
            lastReceivedAt: new Date(nowMs).toISOString(),
          });
        }
        return true;
      }
      if (existing.count >= maxRequests) {
        windows.delete(hookId);
        windows.set(hookId, existing);
        return false;
      }
      existing.count += 1;
      existing.lastReceivedAt = new Date(nowMs).toISOString();
      windows.delete(hookId);
      windows.set(hookId, existing);
      return true;
    },

    lastReceivedAt(hookId: string): string | null {
      return windows.get(hookId)?.lastReceivedAt ?? null;
    },

    snapshot(hookId: string): { count: number; current: boolean; lastReceivedAt: string } | null {
      const existing = windows.get(hookId);
      if (!existing) return null;
      const current = now() - existing.windowStart < windowMs;
      return {
        count: current ? existing.count : 0,
        current,
        lastReceivedAt: existing.lastReceivedAt,
      };
    },

    reset(hookId?: string): void {
      if (hookId === undefined) windows.clear();
      else windows.delete(hookId);
    },

    get size(): number {
      return windows.size;
    },
  };
}
