import { createHash } from "node:crypto";
import { canonicalRequirementContent, type RequirementContent } from "./requirement";
import { canonicalJSON, formatUuidV5 } from "./schema-primitives";
import type { DevelopmentWorkspaceKind } from "./workspace";

export function deterministicUuid(seed: string, fixedVariant = false): string {
  return formatUuidV5(createHash("sha256").update(seed).digest(), fixedVariant);
}

function workspaceIdentity(kind: DevelopmentWorkspaceKind, ownerID: string) {
  return { workspaceID: deterministicUuid(`kabiro-development-workspace-v1:${kind}:${ownerID}`) };
}

export const personalWorkspaceIdentity = (projectID: string, userID: string) =>
  workspaceIdentity("personal", `${projectID}:${userID}`);

export const ticketWorkspaceIdentity = (changeID: string) => workspaceIdentity("ticket", changeID);

export const monitoringDigest = (value: unknown) =>
  createHash("sha256").update(canonicalJSON(value)).digest("hex");

export function requirementDigest(canonicalContent: string) {
  return createHash("sha256").update(canonicalContent).digest("hex");
}

export function createRequirementRevision(input: {
  id: string;
  ticketId: string;
  ordinal: number;
  content: RequirementContent;
}) {
  if (!Number.isSafeInteger(input.ordinal) || input.ordinal < 1) {
    throw new Error("Requirement Revision ordinal must be positive");
  }
  const canonicalContent = canonicalRequirementContent(input.content);
  return Object.freeze({
    id: input.id,
    ticketId: input.ticketId,
    ordinal: input.ordinal,
    canonicalContent,
    contentDigest: requirementDigest(canonicalContent),
  });
}
