import { and, eq, isNotNull, isNull, lte } from "drizzle-orm";
import { agentTurn, change, ticket } from "#db/schema";
import { broadcastWorkerGateIn } from "../conversations/api";
import type { Database } from "./controller-types";

export type WorkerWatchdogVerdict = {
  verdict: "progressing" | "looping" | "drifting" | "needs-decision";
  reason: string;
};

export type WorkerWatchdogInput = {
  elapsedMinutes: number;
  messages: readonly unknown[];
  messagesAvailable: boolean;
  previousSignature?: string | undefined;
  currentSignature: string;
};

function messageText(item: unknown): string {
  if (!item || typeof item !== "object") return "";
  const record = item as Record<string, unknown>;
  const raw =
    typeof record["text"] === "string"
      ? record["text"]
      : typeof record["body"] === "string"
        ? record["body"]
        : typeof record["summary"] === "string"
          ? record["summary"]
          : "";
  return raw.replace(/\s+/g, " ").trim();
}

function stalledToolInPart(part: unknown): string | undefined {
  if (!part || typeof part !== "object") return undefined;
  const p = part as Record<string, unknown>;
  const state =
    p["state"] && typeof p["state"] === "object"
      ? (p["state"] as Record<string, unknown>)
      : undefined;
  const status = state?.["status"] ?? p["status"] ?? p["state"];
  if (status !== "running" && status !== "pending") return undefined;
  const name =
    typeof p["name"] === "string" ? p["name"] : typeof p["tool"] === "string" ? p["tool"] : "tool";
  return name.slice(0, 60);
}

function messageParts(item: unknown): unknown[] {
  if (!item || typeof item !== "object") return [];
  const record = item as Record<string, unknown>;
  if (Array.isArray(record["content"])) return record["content"];
  if (Array.isArray(record["parts"])) return record["parts"];
  return [record];
}

function findStalledToolName(messages: readonly unknown[]): string | undefined {
  for (const item of messages.slice(-6).reverse()) {
    for (const part of messageParts(item)) {
      const stalled = stalledToolInPart(part);
      if (stalled) return stalled;
    }
  }
  return undefined;
}

function buildMessageSignature(messages: readonly unknown[], fallback: string): string {
  if (!messages.length) return `empty:${fallback.slice(0, 120)}`;
  const tail = messages.slice(-4).map((item) => {
    if (!item || typeof item !== "object") return String(item ?? "");
    const record = item as Record<string, unknown>;
    const id = typeof record["id"] === "string" ? record["id"] : "";
    return `${id}:${messageText(record).slice(0, 160)}`;
  });
  return `${messages.length}|${tail.join("|")}`;
}

function hasRepeatedLoop(messages: readonly unknown[]): boolean {
  const recentTexts = messages
    .slice(-6)
    .map((item) => messageText(item).toLowerCase())
    .filter((text) => text.length >= 16);
  if (recentTexts.length < 3) return false;
  const counts = new Map<string, number>();
  for (const text of recentTexts) {
    const next = (counts.get(text) ?? 0) + 1;
    if (next >= 3) return true;
    counts.set(text, next);
  }
  return false;
}

/**
 * Deterministic check for stalled or looping Coding Workers based on elapsed
 * runtime, OpenCode message delta, repeated outputs, and stalled tool calls.
 */
export function evaluateWorkerProgress(input: WorkerWatchdogInput): WorkerWatchdogVerdict {
  const stalledTool = findStalledToolName(input.messages);
  if (stalledTool) {
    return {
      verdict: "looping",
      reason: `Tool call "${stalledTool}" has remained in-flight after ${input.elapsedMinutes} minutes.`,
    };
  }
  if (hasRepeatedLoop(input.messages)) {
    return {
      verdict: "looping",
      reason: `Worker repeated the same output across recent steps over ${input.elapsedMinutes} minutes.`,
    };
  }
  if (input.previousSignature !== undefined && input.previousSignature === input.currentSignature) {
    return {
      verdict: "looping",
      reason: `No new worker activity observed after ${input.elapsedMinutes} minutes.`,
    };
  }
  if (input.messages.length === 0) {
    return {
      verdict: "looping",
      reason: `Worker has been running for ${input.elapsedMinutes} minutes with no captured activity.`,
    };
  }
  return {
    verdict: "progressing",
    reason: "Worker shows distinct recent activity.",
  };
}

export function createWorkerWatchdog(deps: {
  database: Database;
  retainedMessages: (
    conversationID: string,
    contextID?: string,
  ) => Promise<{ messages: unknown[]; messagesAvailable: boolean } | undefined>;
  isClosed: () => boolean;
  signal: AbortSignal;
  stallThresholdMs?: number;
  cooldownMs?: number;
  evaluate?: (
    input: WorkerWatchdogInput,
  ) => Promise<WorkerWatchdogVerdict | undefined> | WorkerWatchdogVerdict | undefined;
}) {
  const stallThresholdMs = deps.stallThresholdMs ?? 8 * 60_000;
  const cooldownMs = deps.cooldownMs ?? 10 * 60_000;
  const evaluate = deps.evaluate ?? evaluateWorkerProgress;
  const checkedAt = new Map<string, number>();
  const lastSignature = new Map<string, string>();

  async function inspectStalledCandidate(
    row: {
      turnId: string;
      projectId: string;
      ticketId: string;
      conversationId: string | null;
      createdAt: Date;
      outcomeSummary: string | null;
    },
    now: number,
  ): Promise<{ checked: boolean; escalated: boolean }> {
    if (deps.signal.aborted) return { checked: false, escalated: false };
    const retained = row.conversationId
      ? await deps.retainedMessages(row.conversationId).catch(() => undefined)
      : undefined;
    const messages = retained?.messages ?? [];
    const currentSignature = buildMessageSignature(messages, row.outcomeSummary ?? "");
    const previousSignature = lastSignature.get(row.turnId);
    lastSignature.set(row.turnId, currentSignature);

    const elapsedMinutes = Math.max(
      1,
      Math.round((now - new Date(row.createdAt).getTime()) / 60_000),
    );
    const verdict = await evaluate({
      elapsedMinutes,
      messages,
      messagesAvailable: retained?.messagesAvailable ?? false,
      previousSignature,
      currentSignature,
    });
    if (!verdict || verdict.verdict === "progressing") return { checked: true, escalated: false };
    await deps.database.client.begin(async (tx) => {
      // Re-verify the turn is still running before escalating.
      const [stillRunning] = await tx<{ id: string }[]>`
        SELECT id FROM kabiro.agent_turn WHERE id = ${row.turnId} AND state = 'running' LIMIT 1`;
      if (!stillRunning) return;
      await broadcastWorkerGateIn(tx, {
        projectId: row.projectId,
        ticketId: row.ticketId,
        gate: "blocked",
        gateKey: `watchdog:${row.turnId}:${verdict.verdict}`,
        summary: verdict.reason,
      });
    });
    return { checked: true, escalated: true };
  }

  return {
    async sweep(): Promise<{ checked: number; escalated: number }> {
      if (deps.isClosed()) return { checked: 0, escalated: 0 };
      const now = Date.now();
      for (const [turnId, at] of checkedAt) {
        if (now - at > cooldownMs * 3) {
          checkedAt.delete(turnId);
          lastSignature.delete(turnId);
        }
      }
      const cutoff = new Date(now - stallThresholdMs);

      const candidates = await deps.database.db
        .select({
          turnId: agentTurn.id,
          projectId: agentTurn.projectId,
          ticketId: agentTurn.ticketId,
          conversationId: agentTurn.conversationId,
          createdAt: agentTurn.createdAt,
          outcomeSummary: agentTurn.outcomeSummary,
        })
        .from(agentTurn)
        .innerJoin(change, eq(change.id, agentTurn.changeId))
        .innerJoin(ticket, eq(ticket.id, agentTurn.ticketId))
        .where(
          and(
            isNotNull(agentTurn.changeId),
            isNotNull(agentTurn.ticketId),
            eq(agentTurn.state, "running"),
            eq(change.state, "active"),
            isNull(ticket.trashedAt),
            lte(agentTurn.createdAt, cutoff),
          ),
        )
        .limit(4);

      if (candidates.length === 0) return { checked: 0, escalated: 0 };

      let checked = 0;
      let escalated = 0;
      for (const row of candidates) {
        if (deps.isClosed() || !row.ticketId) break;
        const lastCheck = checkedAt.get(row.turnId);
        if (lastCheck !== undefined && now - lastCheck < cooldownMs) continue;
        checkedAt.set(row.turnId, now);
        const result = await inspectStalledCandidate({ ...row, ticketId: row.ticketId }, now);
        if (result.checked) checked++;
        if (result.escalated) escalated++;
      }

      return { checked, escalated };
    },
  };
}
