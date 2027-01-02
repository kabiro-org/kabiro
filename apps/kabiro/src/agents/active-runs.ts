import { timingSafeEqual } from "node:crypto";
import type { TurnObservation } from "#domain/conversation";
import type { CodingReasoning, ModelConnectionReference, PlanningReasoning } from "#domain/models";
import { createKeyedQueue } from "../shared/singleflight";

type PendingSteer = {
  id: string;
  commandId: string;
  text: string;
  at: number;
};

export type ActiveRun = {
  id: string;
  commandId: string;
  kind: "plan" | "build" | "repair" | "review";
  projectId: string;
  ticketId: string | null;
  conversationId: string | null;
  changeId: string | null;
  userId: string;
  modelId: string;
  modelConnection?: ModelConnectionReference | undefined;
  subagentModelId?: string | undefined;
  subagentModelConnection?: ModelConnectionReference | undefined;
  subagentReasoning?: PlanningReasoning | undefined;
  codingReasoning?: CodingReasoning | undefined;
  skillRevisionIds: string[];
  attemptId?: string | undefined;
  sessionId?: string | undefined;
  promptId?: string | undefined;
  promptText?: string | undefined;
  pendingSteers?: PendingSteer[] | undefined;
  reviewId?: string | undefined;
  verificationId?: string | undefined;
  commitSha?: string | undefined;
  baseSha?: string | undefined;
  abort: AbortController;
  done?: Promise<void> | undefined;
  startedAt: number;
};

export const ticketOperationQueue = createKeyedQueue();

export function timingSafeEqualString(candidate: string | null, expected: string): boolean {
  if (candidate === null) return false;
  const [left, right] = [Buffer.from(candidate), Buffer.from(expected)];
  return left.length === right.length && timingSafeEqual(left, right);
}

const live = new Map<string, ActiveRun>();
const changes = new Map<string, ActiveRun>();
const recentOutcomes = new Map<string, TurnObservation>();
const MAX_OUTCOMES = 200;

const scopeKey = (r: {
  projectId: string;
  ticketId: string | null;
  conversationId: string | null;
  userId: string;
}) =>
  `${r.projectId}:${r.ticketId ?? (r.conversationId ? `conv:${r.conversationId}` : `draft:${r.userId}`)}`;

export const activeRuns = {
  get: (id: string) => live.get(id),
  all: () => [...live.values()],
  hasAny: () => live.size > 0,
  byChange: (changeId: string) => changes.get(changeId),
  byConversation: (conversationId: string) =>
    [...live.values()].find((r) => r.conversationId === conversationId && r.changeId === null),
  byCommand: (commandId: string) => [...live.values()].find((r) => r.commandId === commandId),
  byTicket: (ticketId: string) => [...live.values()].find((r) => r.ticketId === ticketId),
  hasActiveChange: (changeId: string) => [...live.values()].some((r) => r.changeId === changeId),
  start(run: ActiveRun): boolean {
    const key = scopeKey(run);
    for (const r of live.values()) if (scopeKey(r) === key) return false;
    live.set(run.id, run);
    if (run.changeId) changes.set(run.changeId, run);
    return true;
  },
  finish(id: string, outcome?: { scope: string; observation: TurnObservation }) {
    const run = live.get(id);
    if (run?.changeId && changes.get(run.changeId) === run) changes.delete(run.changeId);
    live.delete(id);
    if (!outcome) return;
    recentOutcomes.delete(outcome.scope);
    recentOutcomes.set(outcome.scope, outcome.observation);
    if (recentOutcomes.size > MAX_OUTCOMES) {
      const oldest = recentOutcomes.keys().next().value;
      if (oldest !== undefined) recentOutcomes.delete(oldest);
    }
  },
  lastOutcome: (scope: string) => recentOutcomes.get(scope),
  setOutcome(scope: string, observation: TurnObservation) {
    recentOutcomes.delete(scope);
    recentOutcomes.set(scope, observation);
    if (recentOutcomes.size > MAX_OUTCOMES) {
      const oldest = recentOutcomes.keys().next().value;
      if (oldest !== undefined) recentOutcomes.delete(oldest);
    }
  },
  clearProject(projectId: string) {
    for (const [id, r] of live) if (r.projectId === projectId) activeRuns.finish(id);
  },
};
