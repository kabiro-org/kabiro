import { z } from "zod";
import { type AgentMessage, agentMessageSchema, type TurnObservation } from "#domain/conversation";

export { type AgentMessage, agentMessageSchema };

export type AgentViewPatch = {
  readonly computeWait?: string | null;
  readonly state?: AgentView["state"];
  readonly runtimeState?: string | null;
  readonly lastError?: string | null;
  readonly commitSHA?: string | null;
  readonly messagesAvailable?: boolean;
  readonly sessionAvailable?: boolean;
  readonly runtimeConnected?: boolean;
  readonly turn?: TurnObservation | null;
  readonly todos?: AgentTodoItem[] | null;
  readonly lastMessageTextAppend?: string;
  readonly messagesPrefix?: number;
  readonly messagesTail?: AgentMessage[];
  readonly admittedPrefix?: number;
  readonly admittedTail?: Array<AgentMessage & { role: "user" }> | null;
};

export type ActivityEvent<T, P = AgentViewPatch> =
  { type: "snapshot"; view: T } | { type: "patch"; patch: P } | { type: "heartbeat" };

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

function commonPrefixLength<T>(prev: readonly T[], next: readonly T[]): number {
  const limit = Math.min(prev.length, next.length);
  let i = 0;
  while (i < limit && JSON.stringify(prev[i]) === JSON.stringify(next[i])) i++;
  return i;
}

const SCALAR_VIEW_FIELDS = ["computeWait", "runtimeState", "lastError", "commitSHA"] as const;
const BOOLEAN_VIEW_FIELDS = ["messagesAvailable", "sessionAvailable", "runtimeConnected"] as const;
const JSON_VIEW_FIELDS = ["turn", "todos"] as const;

function diffMessages(
  prev: readonly AgentMessage[],
  next: readonly AgentMessage[],
  set: (key: string, value: unknown) => void,
) {
  const prefix = commonPrefixLength(prev, next);
  if (prefix === prev.length && prefix === next.length) return;
  const [prevLast, nextLast] = [prev[prefix], next[prefix]];
  const isAppendOnly =
    prev.length === next.length &&
    prefix === next.length - 1 &&
    prevLast !== undefined &&
    nextLast !== undefined &&
    nextLast.text.length > prevLast.text.length &&
    nextLast.text.startsWith(prevLast.text) &&
    JSON.stringify({ ...prevLast, text: "" }) === JSON.stringify({ ...nextLast, text: "" });
  if (isAppendOnly) {
    set("lastMessageTextAppend", nextLast.text.slice(prevLast.text.length));
    return;
  }
  set("messagesPrefix", prefix);
  set("messagesTail", next.slice(prefix));
}

function diffAdmittedMessages(
  prev: AgentView["admittedMessages"],
  next: AgentView["admittedMessages"],
  set: (key: string, value: unknown) => void,
) {
  if (next === undefined) {
    if (prev !== undefined) set("admittedTail", null);
    return;
  }
  const prevList = prev ?? [];
  const prefix = commonPrefixLength(prevList, next);
  if (prefix !== prevList.length || prefix !== next.length || prev === undefined) {
    set("admittedPrefix", prefix);
    set("admittedTail", next.slice(prefix));
  }
}

export function diffAgentView(prev: AgentView, next: AgentView): AgentViewPatch | null {
  const patch: Record<string, unknown> = {};
  let changed = false;
  const set = (key: string, value: unknown) => {
    patch[key] = value;
    changed = true;
  };
  if (prev.state !== next.state) set("state", next.state);
  for (const k of SCALAR_VIEW_FIELDS) {
    if ((prev[k] ?? null) !== (next[k] ?? null)) set(k, next[k] ?? null);
  }
  for (const k of BOOLEAN_VIEW_FIELDS) {
    if (prev[k] !== next[k]) set(k, next[k]);
  }
  for (const k of JSON_VIEW_FIELDS) {
    if (JSON.stringify(prev[k] ?? null) !== JSON.stringify(next[k] ?? null))
      set(k, next[k] ?? null);
  }
  diffMessages(prev.messages, next.messages, set);
  diffAdmittedMessages(prev.admittedMessages, next.admittedMessages, set);
  return changed ? (patch as AgentViewPatch) : null;
}

function patchMessages(prev: readonly AgentMessage[], patch: AgentViewPatch): AgentMessage[] {
  if (patch.lastMessageTextAppend !== undefined && prev.length > 0) {
    const lastIdx = prev.length - 1;
    const last = prev[lastIdx];
    if (last)
      return [
        ...prev.slice(0, lastIdx),
        { ...last, text: `${last.text}${patch.lastMessageTextAppend}` },
      ];
  }
  if (patch.messagesPrefix !== undefined && patch.messagesTail !== undefined) {
    return [...prev.slice(0, patch.messagesPrefix), ...patch.messagesTail];
  }
  return [...prev];
}

export function applyAgentViewPatch(prev: AgentView, patch: AgentViewPatch): AgentView {
  const next: Record<string, unknown> = { ...prev };
  if (patch.state !== undefined) next["state"] = patch.state;
  for (const k of SCALAR_VIEW_FIELDS) {
    if (k in patch) next[k] = patch[k] ?? undefined;
  }
  for (const k of BOOLEAN_VIEW_FIELDS) {
    if (patch[k] !== undefined) next[k] = patch[k];
  }
  for (const k of JSON_VIEW_FIELDS) {
    if (k in patch) next[k] = patch[k] ?? undefined;
  }
  next["messages"] = patchMessages(prev.messages, patch);
  if (patch.admittedTail === null) {
    next["admittedMessages"] = undefined;
  } else if (patch.admittedPrefix !== undefined && patch.admittedTail !== undefined) {
    next["admittedMessages"] = [
      ...(prev.admittedMessages ?? []).slice(0, patch.admittedPrefix),
      ...patch.admittedTail,
    ];
  }
  return next as AgentView;
}
