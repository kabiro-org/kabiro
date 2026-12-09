import type { z } from "zod";
import type { MCPAssignment } from "#domain/skills-and-mcp";
import type { UsageCounters } from "#domain/usage";
import type { ResolvedModelConnection } from "../../agents/models/inference-contracts";
import type { codeReadInput, codeReadResult } from "../../planning/knowledge/contracts";

export class MonitoringDiagnosisError extends Error {
  constructor() {
    super("Diagnosis did not establish the monitoring incident and exact application source");
    this.name = "MonitoringDiagnosisError";
  }
}

export type MonitoringDiagnosisInput = {
  projectId: string;
  userId: string;
  title: string;
  reference: string | null;
  context: string;
  assignment: MCPAssignment;
  assignments?: MCPAssignment[];
  instructions?: string;
  modelId: string;
  connection: ResolvedModelConnection;
  mcp: {
    call(
      assignment: MCPAssignment,
      projectId: string,
      userId: string,
      name: string,
      args: Record<string, unknown>,
      authorize: () => Promise<void>,
      signal: AbortSignal,
    ): Promise<{ content: string; isError: boolean }>;
  };
  code: {
    codePaths(
      projectId: string,
      query: string,
      userId: string,
    ): Promise<{ commitSha: string; paths: string[]; truncated: boolean }>;
    code(
      projectId: string,
      input: z.output<typeof codeReadInput>,
      userId: string,
    ): Promise<z.output<typeof codeReadResult>>;
  };
  signal: AbortSignal;
  authorize(): Promise<void>;
  usage: {
    begin(): Promise<void>;
    record(entry: {
      eventID: string;
      source: "step" | "title" | "compaction" | "unobserved";
      outcome: "completed" | "failed" | "interrupted" | "unknown";
      counters: UsageCounters;
      occurredAt: string;
    }): Promise<void>;
    settle(outcome: "completed" | "failed" | "interrupted" | "unknown"): Promise<void>;
  };
  observe(value: {
    kind: string;
    digest: string;
    path?: string;
    commitSha?: string;
  }): Promise<void>;
};

export async function diagnoseMonitoringIncident(input: MonitoringDiagnosisInput) {
  input.signal.throwIfAborted();
  const { diagnoseMonitoringIncident: diagnose } = await import("./diagnosis-engine");
  input.signal.throwIfAborted();
  return diagnose(input, MonitoringDiagnosisError);
}
