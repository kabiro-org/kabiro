import { z } from "zod";

export const promotionRetryInput = z.strictObject({
  commandId: z.uuid(),
  promotionId: z.uuid(),
});
