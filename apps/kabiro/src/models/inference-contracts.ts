import type { ModelProvider } from "#domain/conversation/model-connection";
import type { CodingReasoning } from "#domain/conversation/model-settings";
import type { UsageCounters } from "#domain/conversation/usage";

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
