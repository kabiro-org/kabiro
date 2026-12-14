import { createHash } from "node:crypto";
import { z } from "zod";
import { codingReasoningInput } from "./models";
import { formatUuidV5 } from "./schema-primitives";

export function changeIdentity(ticketID: string, approvedRequirementRevisionID: string) {
  const digest = createHash("sha256")
    .update(`${ticketID}:${approvedRequirementRevisionID}`)
    .digest();
  return {
    changeID: formatUuidV5(digest, true),
    branchName: `kabiro/change-${digest.subarray(0, 6).toString("hex")}`,
  };
}

export const promotionRetryInput = z.strictObject({
  commandId: z.uuid(),
  promotionId: z.uuid(),
});

export const implementationInput = z
  .object({
    commandId: z.uuid(),
    revisionId: z.uuid(),
    technicalDesignRevisionId: z.uuid().optional(),
    codingReasoning: codingReasoningInput.optional(),
  })
  .strict();
