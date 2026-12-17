import { z } from "zod";
import { type AgentMessage, agentMessageSchema, type TurnObservation } from "#domain/conversation";

export { type AgentMessage, agentMessageSchema };

export type ActivityEvent<T> = { type: "snapshot"; view: T } | { type: "heartbeat" };

export const agentTodoItemSchema = z.object({
  id: z.string().min(1).max(120),
  content: z.string().min(1).max(400),
  status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
});
export type AgentTodoItem = z.infer<typeof agentTodoItemSchema>;

export type AgentView = {
  computeWait?: string | undefined;
  state: "idle" | "starting" | "working" | "waiting" | "stopped" | "failed" | "committed";
  runtimeState?: string | undefined;
  lastError?: string | undefined;
  commitSHA?: string | undefined;
  messages: AgentMessage[];
  admittedMessages?: Array<AgentMessage & { role: "user" }> | undefined;
  todos?: AgentTodoItem[] | undefined;
  messagesAvailable: boolean;
  sessionAvailable: boolean;
  runtimeConnected: boolean;
  turn?: TurnObservation | undefined;
};
