import { createHash } from "node:crypto";

export type DevelopmentWorkspaceKind = "personal" | "ticket";

function identity(kind: DevelopmentWorkspaceKind, ownerID: string) {
  const bytes = Buffer.from(
    createHash("sha256").update(`kabiro-development-workspace-v1:${kind}:${ownerID}`).digest(),
  );
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return {
    workspaceID: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`,
  };
}

export const personalWorkspaceIdentity = (projectID: string, userID: string) =>
  identity("personal", `${projectID}:${userID}`);

export const ticketWorkspaceIdentity = (changeID: string) => identity("ticket", changeID);
