import { configuredAttachmentLimits } from "../../planning/attachments/api";
import { sessionSchema } from "../../platform/access/contracts";
import { objectStorageConfigured } from "../../platform/storage/objects";
import { type Bootstrap, bootstrapSchema } from "./contracts";

export function createBootstrapService(options: {
  policy(): Bootstrap["identity"];
  forgeOrigins: NonNullable<Bootstrap["forgeOrigins"]>;
  modelAvailability(): Promise<boolean>;
}) {
  return {
    modelAvailability: options.modelAvailability,
    async get(rawSession: unknown): Promise<Bootstrap> {
      // Auth's internal session contains tokens and expiry metadata. The UI
      // receives only this public projection, not the auth SDK's native object.
      const session = sessionSchema.nullable().parse(rawSession);
      const modelRelayConfigured = await options.modelAvailability();
      return bootstrapSchema.parse({
        session,
        identity: options.policy(),
        forgeOrigins: options.forgeOrigins,
        modelRelayConfigured,
        attachmentLimits: {
          ...configuredAttachmentLimits(),
          configured: objectStorageConfigured(),
        },
      });
    },
  };
}
