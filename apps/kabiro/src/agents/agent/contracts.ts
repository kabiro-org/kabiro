import type { HumanControlLease } from "#domain/agent-execution";
import { type AgentMessage, agentMessageSchema, type TurnObservation } from "#domain/conversation";

export { type AgentMessage, agentMessageSchema };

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
  hasMoreMessages?: boolean | undefined;
  olderCursor?: string | undefined;
  incremental?: boolean | undefined;
  afterMessageId?: string | undefined;
  admittedMessages?: Array<AgentMessage & { role: "user" }> | undefined;
  todos?: AgentTodoItem[] | undefined;
  messagesAvailable: boolean;
  sessionAvailable: boolean;
  runtimeConnected: boolean;
  canRewind?: boolean | undefined;
  humanControl?: HumanControlLease | undefined;
  turn?: TurnObservation | undefined;
};

const messageRootId = (id: string) => id.split(":")[0] ?? id;

/** Last message ID strictly before the actively mutating tail (streaming message or running tools). */
export function settledMessageCursor(messages: readonly AgentMessage[]): string | undefined {
  const last = messages.at(-1);
  if (!last || messages.length < 2) return undefined;
  const mutableRoots = new Set<string>([messageRootId(last.id)]);
  for (const m of messages) {
    const status = m.activity?.status;
    if (status === "running" || status === "pending") mutableRoots.add(messageRootId(m.id));
  }
  const tailStart = messages.findIndex((m) => mutableRoots.has(messageRootId(m.id)));
  return tailStart > 0 ? messages[tailStart - 1]?.id : undefined;
}

export function sliceIncrementalMessages(
  messages: AgentMessage[],
  afterMessageId?: string | undefined,
): { messages: AgentMessage[]; incremental?: true; afterMessageId?: string } {
  if (!afterMessageId) return { messages };
  const idx = messages.findIndex((m) => m.id === afterMessageId);
  if (idx < 0) return { messages };
  return { messages: messages.slice(idx + 1), incremental: true, afterMessageId };
}

export function mergeIncrementalMessages(
  prev: readonly AgentMessage[] | undefined,
  next: readonly AgentMessage[],
  afterMessageId?: string | undefined,
  incremental?: boolean | undefined,
): AgentMessage[] {
  if (!prev?.length) return [...next];
  if (!incremental || !afterMessageId) {
    const first = next[0];
    const index = first ? prev.findIndex((message) => message.id === first.id) : -1;
    return index > 0 ? [...prev.slice(0, index), ...next] : [...next];
  }
  const idx = prev.findIndex((m) => m.id === afterMessageId);
  if (idx < 0) return [...next];
  return [...prev.slice(0, idx + 1), ...next];
}
