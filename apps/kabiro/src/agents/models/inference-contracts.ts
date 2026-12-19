import type { CodingReasoning, ModelProvider } from "#domain/models";
import type { UsageCounters } from "#domain/usage";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

export type ResolvedModelConnection = {
  provider?: ModelProvider;
  baseURL?: string;
  apiKey: string;
};

// Model calls report steps or an unobserved gap; journal-only events stay with Usage.
type ModelUsageOutcome = "completed" | "failed" | "interrupted";
export type ModelUsageSink = {
  begin(): Promise<void>;
  record(entry: {
    eventID: string;
    source: "step" | "unobserved";
    outcome: ModelUsageOutcome;
    counters: UsageCounters;
    occurredAt: string;
  }): Promise<void>;
  settle(outcome: ModelUsageOutcome): Promise<void>;
};

export type ModelProbeInput = {
  connection: ResolvedModelConnection;
  modelId: string;
  signal: AbortSignal;
  role?: "planning" | "build";
  usageSink?: ModelUsageSink;
  reasoningEffort?: CodingReasoning;
};
