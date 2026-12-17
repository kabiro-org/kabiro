import {
  type AgentEvalChecks,
  agentEvalChecksSchema,
  type ProjectAgentChatMessage,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type StudioEvalUpsert,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { plainErrorMessage } from "../../shared/command-error";
import { readEventStream } from "../conversations/client";
import type { AgentStudioChatTurn } from "./agent-studio-chat-pane";

export const errorText = (cause: unknown): string =>
  plainErrorMessage(cause instanceof Error ? cause.message : String(cause));

export const totalRunTokens = (
  inputTokens: number | null,
  outputTokens: number | null,
): number | undefined =>
  inputTokens !== null || outputTokens !== null
    ? (inputTokens ?? 0) + (outputTokens ?? 0)
    : undefined;

export const newChatThreadId = (): string => `thread-${crypto.randomUUID().slice(0, 8)}`;

export const formatDuration = (ms: number): string =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;

export const formatBytes = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;

export const formatScorePct = (score: number | null): string =>
  score !== null ? `${Math.round(score * 100)}%` : "—";

export const visibleRunSteps = (
  steps: readonly ProjectAgentRunStep[] | undefined,
): ProjectAgentRunStep[] =>
  (steps ?? []).filter((s) => s.kind !== "model" || (steps?.length ?? 0) > 1);

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file."));
    reader.readAsDataURL(file);
  });
}

export type ChatThreadSummary = { id: string; label: string; count: number; lastAt: string };

export function buildChatThreads(runs: readonly ProjectAgentRunView[]): ChatThreadSummary[] {
  const byId = new Map<string, ChatThreadSummary>();
  for (const run of runs) {
    const tid = run.threadId ?? "default";
    const existing = byId.get(tid);
    if (existing) {
      existing.count += 1;
      existing.lastAt = run.createdAt;
    } else {
      byId.set(tid, {
        id: tid,
        label: run.inputText.slice(0, 42) || t("desktop.agentsChatThreadLabel"),
        count: 1,
        lastAt: run.createdAt,
      });
    }
  }
  return [...byId.values()].reverse();
}

export const hydrateThreadTurns = (
  runs: readonly ProjectAgentRunView[],
  tid: string,
): AgentStudioChatTurn[] =>
  runs
    .filter((r) => (r.threadId ?? "default") === tid)
    .flatMap<AgentStudioChatTurn>((run) => [
      { id: `${run.id}-u`, role: "user", content: run.inputText },
      {
        id: `${run.id}-a`,
        role: "assistant",
        content: run.outputText,
        durationMs: run.durationMs,
        tokens: totalRunTokens(run.inputTokens, run.outputTokens),
        steps: run.steps,
        error: run.errorMessage ?? undefined,
      },
    ]);

type SsePayload =
  | { type: "delta"; text: string }
  | { type: "step"; step: ProjectAgentRunStep }
  | { type: "done"; run: ProjectAgentRunView }
  | { type: "error"; message: string };

const SSE_PAYLOAD_TYPES = new Set(["delta", "step", "done", "error"]);

export async function streamAgentChatTurn(input: {
  projectID: string;
  agentSlug: string;
  threadId: string;
  message: string;
  history: readonly ProjectAgentChatMessage[];
  onDelta: (text: string) => void;
  onStep: (step: ProjectAgentRunStep) => void;
  onDone: (run: ProjectAgentRunView) => void;
}): Promise<void> {
  await readEventStream<SsePayload | null, void>({
    disconnectMessage: "Chat stream disconnected before completion.",
    open: async (signal) => {
      const response = await fetch(
        `/api/project-agents/${encodeURIComponent(input.projectID)}/agents/${encodeURIComponent(input.agentSlug)}/chat/stream`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream" },
          signal,
          body: JSON.stringify({
            threadId: input.threadId,
            message: input.message,
            history: input.history,
          }),
        },
      );
      if (!response.ok || !response.body) {
        const failure = (await response.json().catch(() => null)) as { error?: unknown } | null;
        throw new Error(
          typeof failure?.error === "string" ? failure.error : `Chat failed (${response.status}).`,
        );
      }
      const decoder = new TextDecoder();
      let buffer = "";
      const emitFrame = (
        frame: string,
        controller: TransformStreamDefaultController<SsePayload | null>,
      ) => {
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("\n");
        if (!data) return;
        try {
          const parsed = JSON.parse(data) as Record<string, unknown> | null;
          if (parsed && typeof parsed === "object" && SSE_PAYLOAD_TYPES.has(String(parsed["type"])))
            controller.enqueue(parsed as SsePayload);
        } catch {
          /* Ignore malformed SSE keepalive/comment frames. */
        }
      };
      return response.body.pipeThrough(
        new TransformStream<Uint8Array, SsePayload | null>({
          transform(chunk, controller) {
            buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
            for (let idx = buffer.indexOf("\n\n"); idx !== -1; idx = buffer.indexOf("\n\n")) {
              emitFrame(buffer.slice(0, idx), controller);
              buffer = buffer.slice(idx + 2);
            }
          },
          flush(controller) {
            buffer += decoder.decode().replace(/\r\n/g, "\n");
            if (buffer.trim()) emitFrame(buffer, controller);
          },
        }),
      );
    },
    parse: (value) => ({ success: true as const, data: (value ?? null) as SsePayload | null }),
    onInvalidFrame: () => undefined,
    onEvent(payload) {
      if (!payload) return undefined;
      if (payload.type === "delta") input.onDelta(payload.text);
      else if (payload.type === "step") input.onStep(payload.step);
      else if (payload.type === "done") {
        input.onDone(payload.run);
        return { stop: true, result: undefined };
      } else if (payload.type === "error") throw new Error(payload.message);
      return undefined;
    },
  });
}

export type EvalImportParseResult =
  { ok: true; cases: readonly StudioEvalUpsert[] } | { ok: false; error: string };

const MAX_IMPORT_EVAL_CASES = 100;

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const pushRow = () => {
    row.push(field);
    rows.push(row);
    row = [];
    field = "";
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"' && field.length === 0) inQuotes = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      pushRow();
    } else field += ch;
  }
  if (field.length > 0 || row.length > 0) pushRow();
  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function parseEvalRowExtras(raw: Record<string, unknown>) {
  const id =
    typeof raw["id"] === "string" && raw["id"].trim() ? raw["id"].trim().slice(0, 100) : undefined;
  const category =
    typeof raw["category"] === "string" && raw["category"].trim()
      ? raw["category"].trim().slice(0, 80)
      : undefined;
  const followUps = Array.isArray(raw["followUps"])
    ? raw["followUps"]
        .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
        .slice(0, 6)
    : undefined;
  let checks: AgentEvalChecks | undefined;
  if (raw["checks"] && typeof raw["checks"] === "object") {
    const parsed = agentEvalChecksSchema.safeParse(raw["checks"]);
    if (parsed.success && Object.keys(parsed.data).length > 0) checks = parsed.data;
  }
  return {
    ...(id ? { id } : {}),
    ...(category ? { category } : {}),
    ...(followUps?.length ? { followUps } : {}),
    ...(checks ? { checks } : {}),
  };
}

function validateEvalRows(
  rows: readonly Record<string, unknown>[],
  rowNumber: (index: number) => number,
  emptyError: string,
  rowError: (rowNum: number, missingType: boolean) => string,
): EvalImportParseResult {
  if (rows.length === 0) return { ok: false, error: emptyError };
  if (rows.length > MAX_IMPORT_EVAL_CASES)
    return {
      ok: false,
      error: `Import supports up to ${MAX_IMPORT_EVAL_CASES} test cases at once.`,
    };
  const cases: StudioEvalUpsert[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i];
    if (
      typeof raw?.["name"] !== "string" ||
      typeof raw["prompt"] !== "string" ||
      typeof raw["expected"] !== "string"
    )
      return { ok: false, error: rowError(rowNumber(i), true) };
    const name = raw["name"].trim().slice(0, 120);
    const prompt = raw["prompt"].trim().slice(0, 4000);
    const expected = raw["expected"].trim().slice(0, 4000);
    if (!name || !prompt || !expected) return { ok: false, error: rowError(rowNumber(i), false) };
    cases.push({ name, prompt, expected, ...parseEvalRowExtras(raw) });
  }
  return { ok: true, cases };
}

export function parseEvalImportText(raw: string): EvalImportParseResult {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) return { ok: false, error: "Paste JSON or CSV rows to import." };
  if (text.startsWith("[") || text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: "Invalid JSON: check brackets and quotes." };
    }
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(obj?.["cases"])
        ? obj["cases"]
        : Array.isArray(obj?.["evals"])
          ? obj["evals"]
          : null;
    if (!list)
      return { ok: false, error: "Expected a JSON array of { name, prompt, expected } objects." };
    return validateEvalRows(
      list.map((item) =>
        item && typeof item === "object" ? (item as Record<string, unknown>) : {},
      ),
      (i) => i + 1,
      "No test cases found.",
      (n, missingType) =>
        `Row ${n} must include ${missingType ? "" : "non-empty "}name, prompt, and expected.`,
    );
  }
  const rows = parseCsvRows(text);
  if (rows.length === 0) return { ok: false, error: "No test cases found." };
  const header = (rows[0] ?? []).map((cell) => cell.trim().toLowerCase());
  const cols = [
    header.findIndex((c) => c === "name" || c === "title" || c === "test"),
    header.findIndex((c) => c === "prompt" || c === "input" || c === "message"),
    header.findIndex((c) => c === "expected" || c === "expectation" || c === "criteria"),
  ];
  const categoryCol = header.findIndex((c) => c === "category" || c === "group");
  const hasHeader = cols.every((idx) => idx !== -1);
  const [nameCol, promptCol, expectedCol] = hasHeader ? cols : [0, 1, 2];
  const startRow = hasHeader ? 1 : 0;
  return validateEvalRows(
    rows.slice(startRow).map((cells) => ({
      ...(categoryCol !== -1 ? { category: cells[categoryCol] ?? "" } : {}),
      name: cells[nameCol ?? 0] ?? "",
      prompt: cells[promptCol ?? 1] ?? "",
      expected: cells[expectedCol ?? 2] ?? "",
    })),
    (i) => i + 1 + startRow,
    "No test cases found after header row.",
    (n) => `Row ${n} must include name, prompt, and expected columns.`,
  );
}
