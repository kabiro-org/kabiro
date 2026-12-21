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

export const requirementDigest = (canonicalContent: string) =>
  createHash("sha256").update(canonicalContent).digest("hex");

export function changeIdentity(ticketID: string, approvedRequirementRevisionID: string) {
  const digest = createHash("sha256")
    .update(`${ticketID}:${approvedRequirementRevisionID}`)
    .digest();
  return {
    changeID: formatUuidV5(digest, true),
    branchName: `kabiro/change-${digest.subarray(0, 6).toString("hex")}`,
  };
}
