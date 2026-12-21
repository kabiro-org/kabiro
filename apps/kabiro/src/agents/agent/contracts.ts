import { type AgentMessage, agentMessageSchema, type TurnObservation } from "#domain/conversation";

export { type AgentMessage, agentMessageSchema };

export type AgentViewPatch = {
  state?: AgentView["state"];
  runtimeState?: string | null;
  lastError?: string | null;
  commitSHA?: string | null;
  messagesAvailable?: boolean;
  sessionAvailable?: boolean;
  runtimeConnected?: boolean;
  turn?: TurnObservation | null;
  todos?: AgentTodoItem[] | null;
  admittedMessages?: Array<AgentMessage & { role: "user" }> | null;
  messagesFrom?: number;
  messages?: AgentMessage[];
};

export type ActivityEvent<T, P = AgentViewPatch> =
  { type: "snapshot"; view: T } | { type: "patch"; patch: P } | { type: "heartbeat" };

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

const jsonEqual = (a: unknown, b: unknown) =>
  a === b || (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b));

export function diffAgentView(prev: AgentView, next: AgentView): AgentViewPatch | null {
  const patch: AgentViewPatch = {};
  let changed = false;
  if (prev.state !== next.state) [patch.state, changed] = [next.state, true];
  if (prev.runtimeState !== next.runtimeState)
    [patch.runtimeState, changed] = [next.runtimeState ?? null, true];
  if (prev.lastError !== next.lastError)
    [patch.lastError, changed] = [next.lastError ?? null, true];
  if (prev.commitSHA !== next.commitSHA)
    [patch.commitSHA, changed] = [next.commitSHA ?? null, true];
  if (prev.messagesAvailable !== next.messagesAvailable)
    [patch.messagesAvailable, changed] = [next.messagesAvailable, true];
  if (prev.sessionAvailable !== next.sessionAvailable)
    [patch.sessionAvailable, changed] = [next.sessionAvailable, true];
  if (prev.runtimeConnected !== next.runtimeConnected)
    [patch.runtimeConnected, changed] = [next.runtimeConnected, true];
  if (!jsonEqual(prev.turn, next.turn)) [patch.turn, changed] = [next.turn ?? null, true];
  if (!jsonEqual(prev.todos, next.todos)) [patch.todos, changed] = [next.todos ?? null, true];
  if (!jsonEqual(prev.admittedMessages, next.admittedMessages))
    [patch.admittedMessages, changed] = [next.admittedMessages ?? null, true];

  let prefix = 0;
  const minLen = Math.min(prev.messages.length, next.messages.length);
  while (prefix < minLen && jsonEqual(prev.messages[prefix], next.messages[prefix])) prefix++;
  if (prefix < prev.messages.length || prefix < next.messages.length) {
    patch.messagesFrom = prefix;
    patch.messages = next.messages.slice(prefix);
    changed = true;
  }
  return changed ? patch : null;
}

export function applyAgentViewPatch(prev: AgentView, patch: AgentViewPatch): AgentView {
  const next: AgentView = { ...prev };
  if (patch.state !== undefined) next.state = patch.state;
  if ("runtimeState" in patch) next.runtimeState = patch.runtimeState ?? undefined;
  if ("lastError" in patch) next.lastError = patch.lastError ?? undefined;
  if ("commitSHA" in patch) next.commitSHA = patch.commitSHA ?? undefined;
  if (patch.messagesAvailable !== undefined) next.messagesAvailable = patch.messagesAvailable;
  if (patch.sessionAvailable !== undefined) next.sessionAvailable = patch.sessionAvailable;
  if (patch.runtimeConnected !== undefined) next.runtimeConnected = patch.runtimeConnected;
  if ("turn" in patch) next.turn = patch.turn ?? undefined;
  if ("todos" in patch) next.todos = patch.todos ?? undefined;
  if ("admittedMessages" in patch) next.admittedMessages = patch.admittedMessages ?? undefined;
  if (patch.messagesFrom !== undefined && patch.messages !== undefined)
    next.messages = [...prev.messages.slice(0, patch.messagesFrom), ...patch.messages];
  return next;
}
