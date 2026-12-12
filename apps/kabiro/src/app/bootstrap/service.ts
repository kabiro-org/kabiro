import { createHmac } from "node:crypto";
import { configuredAttachmentLimits } from "../../planning/attachments/api";
import { sessionSchema } from "../../platform/access/contracts";
import { objectStorageConfigured } from "../../platform/storage/objects";
import type { UIPreference } from "../preferences/contracts";
import { type Bootstrap, bootstrapSchema } from "./contracts";

export function createBootstrapService(options: {
  policy(): Bootstrap["identity"];
  preference(userID: string): Promise<UIPreference>;
  signingKey: string;
  planningCacheEpoch?: string;
  forgeOrigins: NonNullable<Bootstrap["forgeOrigins"]>;
  modelAvailability(): Promise<boolean>;
}) {
  // The bootstrap administrator ID and public origin can recur in a fresh
  // installation. Neither may select another installation's offline cache.
  const planningCacheHmac = createHmac("sha256", options.signingKey).update(
    "kabiro-planning-cache-v1",
  );
  // A restored deployment can retain its signing key but must use a separate cache scope.
  if (options.planningCacheEpoch !== undefined)
    planningCacheHmac.update("\0").update(options.planningCacheEpoch);
  const planningCacheScope = planningCacheHmac.digest("hex");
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
        planningCacheScope,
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
