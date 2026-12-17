import { z } from "zod";
import type { ModelProbeResult } from "#domain/models";

export function reportedModelLimits(
  headers: Headers | Record<string, string> | undefined,
): ModelProbeResult["limits"] {
  const values = new Headers(headers);
  function count(...names: string[]) {
    for (const name of names) {
      const value = values.get(name);
      if (value === null || !/^\d{1,16}$/.test(value)) continue;
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
    return null;
  }
  return {
    requests: count("x-ratelimit-limit-requests", "anthropic-ratelimit-requests-limit"),
    tokens: count("x-ratelimit-limit-tokens", "anthropic-ratelimit-tokens-limit"),
    remainingRequests: count(
      "x-ratelimit-remaining-requests",
      "anthropic-ratelimit-requests-remaining",
    ),
    remainingTokens: count("x-ratelimit-remaining-tokens", "anthropic-ratelimit-tokens-remaining"),
  };
}

function errorHttpStatus(rec: Record<string, unknown>): number | undefined {
  if (typeof rec["statusCode"] === "number") return rec["statusCode"];
  if (typeof rec["status"] === "number") return rec["status"];
  const http = rec["http"];
  if (
    http &&
    typeof http === "object" &&
    typeof (http as Record<string, unknown>)["status"] === "number"
  ) {
    return (http as Record<string, unknown>)["status"] as number;
  }
  return undefined;
}

export function modelProbeFailure(
  cause: unknown,
  signal?: AbortSignal,
): ModelProbeResult["status"] {
  if (signal?.aborted)
    return signal.reason instanceof Error && signal.reason.name === "TimeoutError"
      ? "timeout"
      : "stopped";
  let current: unknown = cause;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth++) {
    const rec = current as Record<string, unknown>;
    const status = errorHttpStatus(rec);
    if (status === 401) return "invalid-credentials";
    if (status === 403 || status === 404) return "model-denied";
    if (status === 429) return "rate-limited";
    if (status === 400 || status === 422) return "unsupported";
    current = rec["reason"] ?? rec["cause"];
  }
  return cause instanceof z.ZodError ? "unsupported" : "unavailable";
}
