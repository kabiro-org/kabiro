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
  const r = item as Record<string, unknown>;
  const raw =
    typeof r["text"] === "string"
      ? r["text"]
      : typeof r["body"] === "string"
        ? r["body"]
        : typeof r["summary"] === "string"
          ? r["summary"]
          : "";
  return raw.replace(/\s+/g, " ").trim();
}

function stalledToolInPart(part: unknown): string | undefined {
  if (!part || typeof part !== "object") return undefined;
  const p = part as Record<string, unknown>;
  const st =
    p["state"] && typeof p["state"] === "object"
      ? (p["state"] as Record<string, unknown>)
      : undefined;
  const status = st?.["status"] ?? p["status"] ?? p["state"];
  if (status !== "running" && status !== "pending") return undefined;
  const name =
    typeof p["name"] === "string" ? p["name"] : typeof p["tool"] === "string" ? p["tool"] : "tool";
  return name.slice(0, 60);
}

function findStalledToolName(messages: readonly unknown[]): string | undefined {
  for (const item of messages.slice(-6).reverse()) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const parts = Array.isArray(rec["content"])
      ? rec["content"]
      : Array.isArray(rec["parts"])
        ? rec["parts"]
        : [rec];
    for (const part of parts) {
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
    const r = item as Record<string, unknown>;
    return `${typeof r["id"] === "string" ? r["id"] : ""}:${messageText(r).slice(0, 160)}`;
  });
  return `${messages.length}|${tail.join("|")}`;
}

export function evaluateWorkerProgress(input: WorkerWatchdogInput): WorkerWatchdogVerdict {
  const stalledTool = findStalledToolName(input.messages);
  if (stalledTool) {
    return {
      verdict: "looping",
      reason: `Tool call "${stalledTool}" has remained in-flight after ${input.elapsedMinutes} minutes.`,
    };
  }
  const counts = new Map<string, number>();
  for (const item of input.messages.slice(-6)) {
    const text = messageText(item).toLowerCase();
    if (text.length < 16) continue;
    const next = (counts.get(text) ?? 0) + 1;
    if (next >= 3) {
      return {
        verdict: "looping",
        reason: `Worker repeated the same output across recent steps over ${input.elapsedMinutes} minutes.`,
      };
    }
    counts.set(text, next);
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
  return { verdict: "progressing", reason: "Worker shows distinct recent activity." };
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

  async function inspectCandidate(
    row: {
      turnId: string;
      projectId: string;
      ticketId: string;
      conversationId: string | null;
      createdAt: Date;
      outcomeSummary: string | null;
    },
    now: number,
  ): Promise<boolean> {
    const retained = row.conversationId
      ? await deps.retainedMessages(row.conversationId).catch(() => undefined)
      : undefined;
    const messages = retained?.messages ?? [];
    const currentSignature = buildMessageSignature(messages, row.outcomeSummary ?? "");
    const previousSignature = lastSignature.get(row.turnId);
    lastSignature.set(row.turnId, currentSignature);
    const verdict = await evaluate({
      elapsedMinutes: Math.max(1, Math.round((now - new Date(row.createdAt).getTime()) / 60_000)),
      messages,
      messagesAvailable: retained?.messagesAvailable ?? false,
      previousSignature,
      currentSignature,
    });
    if (!verdict || verdict.verdict === "progressing") return false;
    await deps.database.client.begin(async (tx) => {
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
    return true;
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
            lte(agentTurn.createdAt, new Date(now - stallThresholdMs)),
          ),
        )
        .limit(4);

      let checked = 0;
      let escalated = 0;
      for (const row of candidates) {
        if (deps.isClosed() || deps.signal.aborted || !row.ticketId) break;
        const lastCheck = checkedAt.get(row.turnId);
        if (lastCheck !== undefined && now - lastCheck < cooldownMs) continue;
        checkedAt.set(row.turnId, now);
        checked++;
        if (await inspectCandidate({ ...row, ticketId: row.ticketId }, now)) escalated++;
      }
      return { checked, escalated };
    },
  };
}
