import { requirementContentInput } from "./requirement";
import { nonNegInt, posInt, trimmed } from "./schema-primitives";
import type { MCPLibraryView } from "./skills-and-mcp";
import { z } from "zod";

export const monitoringDiagnosis = z.strictObject({
  outcome: z.enum(["fix", "insufficient-context", "not-application-defect"]),
  explanation: trimmed(4_000),
  title: trimmed(200),
  requirements: requirementContentInput.nullable(),
  code: z.array(z.strictObject({ path: z.string(), commitSha: z.string() })).max(12),
});

export const defaultInputInstructions =
  "Understand incoming requests for this Project. Consult the connected sources and relevant Project knowledge, check existing Tickets, and prepare a clear Ticket with grounded requirements and testable acceptance criteria. Do not invent missing context or start implementation.";

export const defaultAutofixInstructions =
  "Investigate incoming application errors. Verify the reported incident against the connected sources and application code, then prepare a minimal regression fix. Do not turn operational alerts into code changes.";

export const inputInstructions = trimmed(6000);

export const inputDelegation = z.enum(["prepare-ticket", "application-fix-and-delivery"]);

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
  delegation: inputDelegation.default("prepare-ticket"),
});

export const monitoringChange = z.strictObject({ commandId: z.uuid(), expectedVersion: posInt });

const monitoringIncidentState = z.enum([
  "queued",
  "diagnosing",
  "insufficient-context",
  "not-application-defect",
  "prepared",
  "implementing",
  "delivered",
  "blocked",
  "uncertain",
]);

export const monitoringView = z.object({
  canManage: z.boolean(),
  canDelegate: z.boolean(),
  canDisable: z.boolean(),
  prodTraceCount: nonNegInt.default(0),
  hooks: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      version: z.number(),
      enabled: z.boolean(),
      captureOtelPayloads: z.boolean().default(false),
      lastReceivedAt: z.string().nullable().default(null),
      instructions: inputInstructions,
      connectionIds: z.array(z.uuid()),
      sourceIds: z.array(z.uuid()),
      delegation: inputDelegation,
      delegatedBy: z.uuid(),
      policyId: z.uuid(),
      delegationCurrent: z.boolean(),
    }),
  ),
  incidents: z.array(
    z.object({
      id: z.uuid(),
      hookId: z.uuid(),
      title: z.string(),
      state: monitoringIncidentState,
      occurrences: z.number(),
      reason: z.string().nullable(),
      ticketId: z.uuid().nullable(),
      receivedAt: z.string(),
      lastSeenAt: z.string(),
    }),
  ),
});

export function monitoringSourceAvailable(
  entry: MCPLibraryView["entries"][number],
  projectId: string,
) {
  const { connection } = entry;
  const revision = entry.revisions.find((item) => item.id === connection?.revisionId);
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
