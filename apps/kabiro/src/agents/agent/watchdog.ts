import { and, eq, isNotNull, isNull, lte } from "drizzle-orm";
import { z } from "zod";
import { agentTurn, change, ticket } from "#db/schema";
import { type BroadcastPhraser, broadcastWorkerGateIn } from "../conversations/api";
import type { createModelConnections, createModelSettingsController } from "../models/api";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import type { Database } from "./controller-types";

const workerWatchdogVerdictSchema = z.object({
  verdict: z.enum(["progressing", "looping", "drifting", "needs-decision"]),
  reason: z.string().trim().min(1).max(160),
});

export type WorkerWatchdogVerdict = z.infer<typeof workerWatchdogVerdictSchema>;

const WATCHDOG_INSTRUCTIONS = [
  "You are Kabiro's external Worker Watchdog.",
  "Given a Ticket title/goal and a bounded excerpt of a long-running Coding Worker's recent activity, decide whether the worker is genuinely progressing or stuck.",
  "Return ONLY JSON matching { verdict, reason }:",
  '- "progressing": steady forward progress, testing, or implementing toward the goal.',
  '- "looping": repeating the same failing command, error, or edit cycle without progress.',
  '- "drifting": pursuing unrelated work outside the Ticket scope.',
  '- "needs-decision": blocked on missing credentials, ambiguous product choice, or external input.',
  "Keep reason to one crisp plain-language sentence (max 150 chars). Stay conservative: prefer 'progressing' unless there is clear evidence of a stall or loop.",
].join("\n");

function summarizeRecentMessages(messages: unknown[]): string {
  const parts: string[] = [];
  let bytes = 0;
  for (const item of messages.slice(-10)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const role = typeof record["role"] === "string" ? record["role"] : "event";
    const text =
      typeof record["text"] === "string"
        ? record["text"]
        : typeof record["body"] === "string"
          ? record["body"]
          : typeof record["summary"] === "string"
            ? record["summary"]
            : JSON.stringify(record).slice(0, 320);
    const line = `[${role}] ${text.replace(/\s+/g, " ").trim().slice(0, 360)}`;
    const lineBytes = Buffer.byteLength(line);
    if (bytes + lineBytes > 3_600) break;
    parts.push(line);
    bytes += lineBytes;
  }
  return parts.join("\n");
}

export async function evaluateWorkerProgress(input: {
  ticketTitle: string;
  ticketDescription: string;
  elapsedMinutes: number;
  recentActivity: string;
  modelId: string;
  connection: ResolvedModelConnection;
  signal: AbortSignal;
}): Promise<WorkerWatchdogVerdict | undefined> {
  const [{ Agent }, { nativeModel }, { getKabiroMastraRuntime }] = await Promise.all([
    import("@mastra/core/agent"),
    import("../models/native"),
    import("../mastra/api"),
  ]);
  const runtime = getKabiroMastraRuntime();
  const agent = new Agent({
    id: "kabiro-worker-watchdog",
    name: "Kabiro Worker Watchdog",
    instructions: WATCHDOG_INSTRUCTIONS,
    model: await nativeModel(input.connection, input.modelId),
    durable: false,
  });
  const mastra = runtime.createHost({ agents: { watchdog: agent } });
  const prompt = [
    `Ticket: ${input.ticketTitle}`,
    ...(input.ticketDescription ? [`Goal excerpt: ${input.ticketDescription.slice(0, 500)}`] : []),
    `Running for: ${input.elapsedMinutes} minutes without settling`,
    "Recent worker activity:",
    input.recentActivity || "(no retained messages captured yet)",
  ].join("\n");
  try {
    const response = await mastra.getAgent("watchdog").generate(prompt, {
      abortSignal: AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]),
      maxSteps: 1,
      structuredOutput: { schema: workerWatchdogVerdictSchema },
    });
    const parsed = workerWatchdogVerdictSchema.safeParse(response.object);
    return parsed.success ? parsed.data : undefined;
  } catch {
    // Watchdog is strictly fail-open: never disrupt running coding work.
    return undefined;
  }
}

export function createWorkerWatchdog(deps: {
  database: Database;
  modelSettings: ReturnType<typeof createModelSettingsController>;
  modelConnections: ReturnType<typeof createModelConnections>;
  retainedMessages: (
    conversationID: string,
    contextID?: string,
  ) => Promise<{ messages: unknown[]; messagesAvailable: boolean } | undefined>;
  isClosed: () => boolean;
  signal: AbortSignal;
  stallThresholdMs?: number;
  cooldownMs?: number;
  evaluate?: typeof evaluateWorkerProgress;
  broadcastPhraser?: BroadcastPhraser;
}) {
  const stallThresholdMs = deps.stallThresholdMs ?? 8 * 60_000;
  const cooldownMs = deps.cooldownMs ?? 10 * 60_000;
  const evaluate = deps.evaluate ?? evaluateWorkerProgress;
  const checkedAt = new Map<string, number>();

  async function resolveWatchdogModel(
    projectID: string,
    userID: string,
  ): Promise<{ modelId: string; connection: ResolvedModelConnection } | null> {
    // Background work never inherits personal user model configuration.
    try {
      const resolved = await deps.database.client.begin(async (sql) => {
        const id = await deps.modelSettings.resolve("planning", sql, {
          projectID,
          userID,
          personal: false,
        });
        const reference = await deps.modelConnections.reference("planning", sql);
        return { id, reference };
      });
      if (resolved.reference) {
        const connection = await deps.modelConnections.resolve(
          resolved.reference.connectionID,
          resolved.reference.version,
        );
        return { modelId: resolved.id, connection };
      }
      const { installationPlanningConnection } = await import("../models/resolver");
      return { modelId: resolved.id, connection: installationPlanningConnection() };
    } catch {
      return null;
    }
  }

  async function inspectStalledCandidate(
    row: {
      turnId: string;
      projectId: string;
      ticketId: string;
      conversationId: string | null;
      createdBy: string;
      createdAt: Date;
      outcomeSummary: string | null;
      ticketTitle: string;
      ticketDescription: string;
    },
    now: number,
  ): Promise<{ checked: boolean; escalated: boolean }> {
    const model = await resolveWatchdogModel(row.projectId, row.createdBy);
    if (!model) return { checked: false, escalated: false };
    const retained = row.conversationId
      ? await deps.retainedMessages(row.conversationId).catch(() => undefined)
      : undefined;
    const recentActivity = retained?.messages.length
      ? summarizeRecentMessages(retained.messages)
      : (row.outcomeSummary ?? "");
    const elapsedMinutes = Math.max(
      1,
      Math.round((now - new Date(row.createdAt).getTime()) / 60_000),
    );
    const verdict = await evaluate({
      ticketTitle: row.ticketTitle,
      ticketDescription: row.ticketDescription,
      elapsedMinutes,
      recentActivity,
      modelId: model.modelId,
      connection: model.connection,
      signal: deps.signal,
    });
    if (!verdict || verdict.verdict === "progressing") return { checked: true, escalated: false };
    await deps.database.client.begin(async (tx) => {
      // Re-verify the turn is still running before escalating.
      const [stillRunning] = await tx<{ id: string }[]>`
        SELECT id FROM kabiro.agent_turn WHERE id = ${row.turnId} AND state = 'running' LIMIT 1`;
      if (!stillRunning) return;
      await broadcastWorkerGateIn(
        tx,
        {
          projectId: row.projectId,
          ticketId: row.ticketId,
          gate: "blocked",
          gateKey: `watchdog:${row.turnId}:${verdict.verdict}`,
          summary: verdict.reason,
        },
        deps.broadcastPhraser,
      );
    });
    return { checked: true, escalated: true };
  }

  return {
    async sweep(): Promise<{ checked: number; escalated: number }> {
      if (deps.isClosed()) return { checked: 0, escalated: 0 };
      const now = Date.now();
      for (const [turnId, at] of checkedAt) {
        if (now - at > cooldownMs * 3) checkedAt.delete(turnId);
      }
      const cutoff = new Date(now - stallThresholdMs);

      // Fast Path (deterministic SQL, 0 LLM calls when no worker exceeds stall threshold).
      const candidates = await deps.database.db
        .select({
          turnId: agentTurn.id,
          projectId: agentTurn.projectId,
          ticketId: agentTurn.ticketId,
          conversationId: agentTurn.conversationId,
          createdBy: agentTurn.createdBy,
          createdAt: agentTurn.createdAt,
          outcomeSummary: agentTurn.outcomeSummary,
          ticketTitle: ticket.title,
          ticketDescription: ticket.description,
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
