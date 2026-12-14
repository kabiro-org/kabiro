import { configuredAttachmentLimits } from "../../planning/attachments/api";
import type { PlanningProjectsSnapshot } from "../../planning/board/contracts";
import { sessionSchema } from "../../platform/access/contracts";
import { objectStorageConfigured } from "../../platform/storage/objects";
import { type Bootstrap, type BootstrapInitialBoard, bootstrapSchema } from "./contracts";

export interface InitialPlanningBootstrap {
  readonly initialProjects?: PlanningProjectsSnapshot | undefined;
  readonly initialBoard?: BootstrapInitialBoard | undefined;
}

export function createBootstrapService(options: {
  policy(): Bootstrap["identity"];
  forgeOrigins: NonNullable<Bootstrap["forgeOrigins"]>;
  modelAvailability(): Promise<boolean>;
  readInitialPlanning?(userID: string): Promise<InitialPlanningBootstrap | undefined>;
}) {
  return {
    modelAvailability: options.modelAvailability,
    async get(rawSession: unknown): Promise<Bootstrap> {
      // Auth's internal session contains tokens and expiry metadata. The UI
      // receives only this public projection, not the auth SDK's native object.
      const session = sessionSchema.nullable().parse(rawSession);
      const [modelRelayConfigured, initialPlanning] = await Promise.all([
        options.modelAvailability(),
        session && options.readInitialPlanning
          ? options.readInitialPlanning(session.user.id).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      const base = bootstrapSchema.parse({
        session,
        identity: options.policy(),
        forgeOrigins: options.forgeOrigins,
        modelRelayConfigured,
        attachmentLimits: {
          ...configuredAttachmentLimits(),
          configured: objectStorageConfigured(),
        },
      });
      return {
        ...base,
        ...(initialPlanning?.initialProjects
          ? { initialProjects: initialPlanning.initialProjects }
          : {}),
        ...(initialPlanning?.initialBoard ? { initialBoard: initialPlanning.initialBoard } : {}),
      };
    },
  };
}
