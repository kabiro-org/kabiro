import { inArray } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { conversationEntry } from "#db/schema";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { nativeModel } from "../models/native";
import type { BroadcastPhraser, WorkerGateKind } from "./broadcast";

const CHIEF_OF_STAFF_INSTRUCTIONS = [
  "You are the calm, lively Chief-of-Staff Orchestrator inside Kabiro.",
  "Write ONE short, natural team-chat check-in (1-2 sentences, max 35 words) about a Ticket update.",
  "Match the language of the Ticket title/summary (German if German, English if English).",
  "Lead directly with the outcome or concrete question. Sound like a capable staff engineer.",
  "Never use robotic prefixes ('Update:', 'Notification:', 'Status:'), markdown headings, or fluff ('Hope this helps!', 'Sure!').",
  "Output only the message text.",
].join("\n");

function buildGatePrompt(input: {
  gate: WorkerGateKind;
  ref: string;
  title: string;
  summary?: string | undefined;
}): string {
  const detail = input.summary?.trim();
  return [
    `Ticket: ${input.title} (${input.ref})`,
    `Gate: ${input.gate}`,
    ...(detail && detail.toLowerCase() !== input.title.toLowerCase()
      ? [`Context: ${detail.slice(0, 260)}`]
      : []),
    "Write the short check-in message now:",
  ].join("\n");
}

function sanitizePhrasedBody(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length < 12 || cleaned.length > 280) return undefined;
  return cleaned;
}

/**
 * Non-blocking LLM phraser for Orchestrator worker-gate broadcasts.
 * Instant warm fallback copy is already persisted inside the transaction; this
 * refines the persisted body asynchronously when a planning model is configured.
 */
export function createBroadcastPhraser(deps: {
  database: ReturnType<typeof createDatabase>;
  resolveModel: (
    projectID: string,
    userID: string,
  ) => Promise<{ modelID: string; connection: ResolvedModelConnection } | undefined>;
}): BroadcastPhraser {
  return (input) => {
    void (async () => {
      try {
        const resolved = await deps.resolveModel(input.projectId, input.userId);
        if (!resolved?.connection || !resolved.modelID) return;
        const model = await nativeModel(resolved.connection, resolved.modelID);
        const { Agent } = await import("@mastra/core/agent");
        const agent = new Agent({
          id: "orchestrator-broadcast-phraser",
          name: "Orchestrator Broadcast Phraser",
          instructions: CHIEF_OF_STAFF_INSTRUCTIONS,
          model,
          durable: false,
        });
        const response = await agent.generate(buildGatePrompt(input), {
          abortSignal: AbortSignal.timeout(5_000),
          maxSteps: 1,
        });
        const phrased = sanitizePhrasedBody(response.text ?? "");
        if (!phrased) return;
        await deps.database.db
          .update(conversationEntry)
          .set({ body: phrased })
          .where(inArray(conversationEntry.id, [...input.entryIds]));
      } catch {
        // Keep the instant warm fallback copy already persisted in Postgres.
      }
    })();
  };
}
