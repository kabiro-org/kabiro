import { z } from "zod";
import { type AgentMessage, agentMessageSchema, turnObservationInput } from "#domain/conversation";
import { optionalString } from "../../shared/optional-values";

export { type WriterView, writerViewSchema } from "#domain/workspace";
export { type AgentMessage, agentMessageSchema };

export type ActivityEvent<T> = { type: "snapshot"; view: T } | { type: "heartbeat" };

export const agentTodoItemSchema = z.object({
  id: z.string().min(1).max(120),
  content: z.string().min(1).max(400),
  status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
});
export type AgentTodoItem = z.infer<typeof agentTodoItemSchema>;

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
  todos: z.array(agentTodoItemSchema).max(30).optional(),
  messagesAvailable: z.boolean(),
  sessionAvailable: z.boolean(),
  runtimeConnected: z.boolean(),
  stopPending: z.boolean(),
  stopId: z.uuid().nullable(),
  turn: turnObservationInput.optional(),
});

export type AgentView = z.infer<typeof agentViewSchema>;
