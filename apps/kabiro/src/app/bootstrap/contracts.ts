import { z } from "zod";
import { attachmentLimits } from "#domain/conversation";
import { sessionSchema } from "../../platform/access/contracts";
import { uiPreferenceSchema } from "../preferences/contracts";

const bootstrapAttachmentLimitsSchema = z.object({
  fileBytes: z.number().int().positive(),
  messageBytes: z.number().int().positive(),
  configured: z.boolean(),
});

export type BootstrapAttachmentLimits = z.infer<typeof bootstrapAttachmentLimitsSchema>;

export const bootstrapSchema = z.object({
  session: sessionSchema.nullable(),
  uiPreference: uiPreferenceSchema,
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

export type Bootstrap = z.infer<typeof bootstrapSchema>;
