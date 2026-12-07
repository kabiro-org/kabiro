import { z } from "zod";
import { type AgentMessage, agentMessageSchema } from "#domain/conversation/agent-message";
import { turnObservationInput } from "#domain/conversation/turn-observation";
import { optionalString } from "../optional-values";

export { type AgentMessage, agentMessageSchema };
export { type WriterView, writerViewSchema } from "#domain/workspace/writer";

export type ActivityEvent<T> = { type: "snapshot"; view: T } | { type: "heartbeat" };

export const agentViewSchema = z.object({
  computeWait: optionalString,
  transcriptArchive: z
    .object({
      latest: z
        .object({
          turnID: z.uuid(),
          state: z.enum(["pending", "failed", "saved"]),
          attempts: z.number().int().nonnegative(),
          lastError: z.string().max(2000).nullable(),
        })
        .nullable(),
      lastSaved: z
        .object({
          turnID: z.uuid(),
          sessionID: z.string().max(200),
          runtimeAttemptID: z.uuid(),
          savedAt: z.string(),
          throughMessageID: z.string(),
        })
        .nullable(),
      recovery: z.string().max(2000),
    })
    .optional(),
  codingPause: z.object({ reason: z.string(), turnID: z.uuid() }).nullable().optional(),
  state: z.enum(["idle", "starting", "working", "waiting", "stopped", "failed", "committed"]),
  runtimeState: optionalString,
  lastError: optionalString,
  commitSHA: optionalString,
  commitOperation: z
    .object({
      id: z.uuid(),
      state: z.enum(["commit-intended", "committed", "push-intended"]),
      lastError: optionalString,
    })
    .optional(),
  messages: z.array(agentMessageSchema),
  admittedMessages: z.array(agentMessageSchema.extend({ role: z.literal("user") })).optional(),
  messagesAvailable: z.boolean(),
  sessionAvailable: z.boolean(),
  runtimeConnected: z.boolean(),
  stopPending: z.boolean(),
  stopId: z.uuid().nullable(),
  turn: turnObservationInput.optional(),
});

export type AgentView = z.infer<typeof agentViewSchema>;
