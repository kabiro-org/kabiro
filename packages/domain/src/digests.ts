import { createHash } from "node:crypto";
import { canonicalRequirementContent, type RequirementContent } from "./requirement";
import { formatUuidV5 } from "./schema-primitives";
import type { DevelopmentWorkspaceKind } from "./workspace";

function workspaceIdentity(kind: DevelopmentWorkspaceKind, ownerID: string) {
  return {
    workspaceID: formatUuidV5(
      createHash("sha256").update(`kabiro-development-workspace-v1:${kind}:${ownerID}`).digest(),
    ),
  };
}

export const personalWorkspaceIdentity = (projectID: string, userID: string) =>
  workspaceIdentity("personal", `${projectID}:${userID}`);

export const ticketWorkspaceIdentity = (changeID: string) => workspaceIdentity("ticket", changeID);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export const monitoringDigest = (value: unknown) =>
  createHash("sha256").update(canonical(value)).digest("hex");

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
