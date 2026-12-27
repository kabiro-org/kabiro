import { createHash } from "node:crypto";
import { canonicalJSON, formatUuidV5 } from "./schema-primitives";

export const deterministicUuid = (seed: string, fixedVariant = false): string =>
  formatUuidV5(createHash("sha256").update(seed).digest(), fixedVariant);

export const personalWorkspaceIdentity = (projectID: string, userID: string) => ({
  workspaceID: deterministicUuid(`kabiro-development-workspace-v1:personal:${projectID}:${userID}`),
});

export const ticketWorkspaceIdentity = (changeID: string) => ({
  workspaceID: deterministicUuid(`kabiro-development-workspace-v1:ticket:${changeID}`),
});

export const monitoringDigest = (value: unknown) =>
  createHash("sha256").update(canonicalJSON(value)).digest("hex");

export function changeIdentity(ticketID: string) {
  return {
    changeID: ticketID,
    branchName: `kabiro/change-${ticketID.replace(/-/g, "").slice(0, 12)}`,
  };
}
