import { type AgentMessage, agentMessageSchema, type TurnObservation } from "#domain/conversation";

export { type AgentMessage, agentMessageSchema };

export type ActivityEvent<T> = { type: "snapshot"; view: T } | { type: "heartbeat" };

export type AgentTodoItem = {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
};

export type AgentView = {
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
