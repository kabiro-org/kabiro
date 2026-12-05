import type { CodingReasoning } from "#domain/conversation/model-settings";
import type { ModelUsageSink, ResolvedModelConnection } from "./inference-contracts";

export type ModelProbeInput = {
  connection: ResolvedModelConnection;
  modelId: string;
  signal: AbortSignal;
  role?: "planning" | "build";
  usageSink?: ModelUsageSink;
  reasoningEffort?: CodingReasoning;
};
