import { z } from "zod";
import { desktopBackgroundKeys } from "#domain/interface/background";

export const uiPreferenceSchema = z.object({
  desktopBackgroundKey: z.enum(desktopBackgroundKeys),
});

export type UIPreference = z.infer<typeof uiPreferenceSchema>;

export const orchestratorReceiptSchema = z
  .object({
    id: z.string().trim().min(1).max(200),
    ticketId: z.uuid().nullable().optional(),
    ref: z.string().trim().max(32).nullable().optional(),
    label: z.string().trim().min(1).max(240),
    completedAt: z.string().trim().min(1).max(64),
  })
  .strict();

export type PersistedReceipt = z.infer<typeof orchestratorReceiptSchema>;

export const desktopStateSchema = z
  .object({
    chatOpen: z.boolean(),
    activeThreadTicketId: z.uuid().nullable(),
    completedReceipts: z.array(orchestratorReceiptSchema).max(12),
  })
  .strict();

export type DesktopState = z.infer<typeof desktopStateSchema>;

export const desktopStateInput = desktopStateSchema;
