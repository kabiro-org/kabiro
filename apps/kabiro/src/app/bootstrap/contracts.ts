import { z } from "zod";
import { attachmentLimits } from "#domain/conversation";
import type {
  PlanningProjectBoardSnapshot,
  PlanningProjectsSnapshot,
} from "../../planning/board/contracts";
import { sessionSchema } from "../../platform/access/contracts";

const bootstrapAttachmentLimitsSchema = z.object({
  fileBytes: z.number().int().positive(),
  messageBytes: z.number().int().positive(),
  configured: z.boolean(),
});

export type BootstrapAttachmentLimits = z.infer<typeof bootstrapAttachmentLimitsSchema>;

export interface BootstrapInitialBoard {
  readonly projectId: string;
  readonly board: PlanningProjectBoardSnapshot;
}

export interface BootstrapRouteContext {
  readonly pathname?: string | undefined;
  readonly projectId?: string | undefined;
  readonly skipBoard?: boolean | undefined;
}

export const bootstrapSchema = z.object({
  session: sessionSchema.nullable(),
  forgeOrigins: z.object({ browser: z.url(), transport: z.url() }).optional(),
  modelRelayConfigured: z.boolean(),
  attachmentLimits: bootstrapAttachmentLimitsSchema.default({
    ...attachmentLimits,
    configured: false,
  }),
  identity: z
    .object({ companySignIn: z.boolean(), sessionDays: z.number() })
    .default({ companySignIn: false, sessionDays: 7 }),
});

export type Bootstrap = z.infer<typeof bootstrapSchema> & {
  initialProjects?: PlanningProjectsSnapshot | undefined;
  initialBoard?: BootstrapInitialBoard | undefined;
};
