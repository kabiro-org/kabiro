import { z } from "zod";
import { type AgentMessage, agentMessageSchema, turnObservationInput } from "#domain/conversation";
import { optionalString } from "../../shared/optional-values";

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
  state: z.enum(["idle", "starting", "working", "waiting", "stopped", "failed", "committed"]),
  runtimeState: optionalString,
  lastError: optionalString,
  commitSHA: optionalString,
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
