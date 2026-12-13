import { configuredAttachmentLimits } from "../../planning/attachments/api";
import { sessionSchema } from "../../platform/access/contracts";
import { objectStorageConfigured } from "../../platform/storage/objects";
import type { UIPreference } from "../preferences/contracts";
import { type Bootstrap, bootstrapSchema } from "./contracts";

export function createBootstrapService(options: {
  policy(): Bootstrap["identity"];
  preference(userID: string): Promise<UIPreference>;
  forgeOrigins: NonNullable<Bootstrap["forgeOrigins"]>;
  modelAvailability(): Promise<boolean>;
}) {
  return {
    modelAvailability: options.modelAvailability,
    async get(rawSession: unknown): Promise<Bootstrap> {
      // Auth's internal session contains tokens and expiry metadata. The UI
      // receives only this public projection, not the auth SDK's native object.
      const session = sessionSchema.nullable().parse(rawSession);
      const [uiPreference, modelRelayConfigured] = await Promise.all([
        session
          ? options.preference(session.user.id)
          : Promise.resolve({ desktopBackgroundKey: "seaport-at-sunrise" as const }),
        options.modelAvailability(),
      ]);
      return bootstrapSchema.parse({
        session,
        identity: options.policy(),
        uiPreference,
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
