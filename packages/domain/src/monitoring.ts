import { z } from "zod";
import { requirementContentInput } from "./requirement";
import { nonNegInt, posInt, trimmed } from "./schema-primitives";
import type { MCPLibraryView } from "./skills-and-mcp";

export const monitoringDiagnosis = z.strictObject({
  outcome: z.enum(["fix", "insufficient-context", "not-application-defect"]),
  explanation: trimmed(4_000),
  title: trimmed(200),
  requirements: requirementContentInput.nullable(),
  code: z.array(z.strictObject({ path: z.string(), commitSha: z.string() })).max(12),
});

export const defaultInputInstructions =
  "Understand incoming requests for this Project. Consult the connected sources and relevant Project knowledge, check existing Tickets, and prepare a clear Ticket with grounded requirements and testable acceptance criteria. Do not invent missing context or start implementation.";

export const inputInstructions = trimmed(6000);

export const monitoringSave = z.strictObject({
  commandId: z.uuid(),
  id: z.uuid(),
  expectedVersion: nonNegInt,
  name: trimmed(100),
  instructions: inputInstructions.default(defaultInputInstructions),
  connectionIds: z
    .array(z.uuid())
    .max(12)
    .default([])
    .refine((ids) => new Set(ids).size === ids.length),
  enabled: z.boolean(),
  captureOtelPayloads: z.boolean().default(false),
});

export const monitoringChange = z.strictObject({ commandId: z.uuid(), expectedVersion: posInt });

type MonitoringIncidentState =
  | "queued"
  | "diagnosing"
  | "insufficient-context"
  | "not-application-defect"
  | "prepared"
  | "blocked";

export type MonitoringView = {
  canManage: boolean;
  canDisable: boolean;
  prodTraceCount: number;
  hooks: Array<{
    id: string;
    name: string;
    version: number;
    enabled: boolean;
    captureOtelPayloads: boolean;
    lastReceivedAt: string | null;
    instructions: string;
    connectionIds: string[];
    sourceIds: string[];
    delegatedBy: string;
    policyId: string;
  }>;
  incidents: Array<{
    id: string;
    hookId: string;
    title: string;
    state: MonitoringIncidentState;
    occurrences: number;
    reason: string | null;
    ticketId: string | null;
    receivedAt: string;
    lastSeenAt: string;
  }>;
};

export function monitoringSourceAvailable(
  entry: MCPLibraryView["entries"][number],
  projectId: string,
) {
  const { connection } = entry;
  const revision = entry.current.id === connection?.revisionId ? entry.current : undefined;
  return (
    entry.scope !== "personal" &&
    (entry.scope !== "project" || entry.projectId === projectId) &&
    connection?.state === "ready" &&
    Boolean(connection.allowedTools.length) &&
    Boolean(
      revision?.content.roles.includes("planning") && revision.content.roles.includes("build"),
    ) &&
    (entry.scope !== "system" || connection.projectGrants.includes(projectId))
  );
}
