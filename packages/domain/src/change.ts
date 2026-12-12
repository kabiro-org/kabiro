import { createHash } from "node:crypto";
import { z } from "zod";
import { codingReasoningInput } from "./models";

export function changeIdentity(ticketID: string, approvedRequirementRevisionID: string) {
  const digest = createHash("sha256")
    .update(`${ticketID}:${approvedRequirementRevisionID}`)
    .digest("hex");
  const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  return {
    changeID: id,
    branchName: `kabiro/change-${digest.slice(0, 12)}`,
    branchOperationID: `${digest.slice(32, 40)}-${digest.slice(40, 44)}-5${digest.slice(45, 48)}-8${digest.slice(49, 52)}-${digest.slice(52, 64)}`,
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
