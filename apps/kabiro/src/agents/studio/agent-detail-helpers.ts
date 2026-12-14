import {
  type ProjectAgentChatMessage,
  type ProjectAgentEvalView,
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type ProjectAgentSkill,
  slugifyAgentName,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { plainErrorMessage } from "../../shared/command-error";
import { readEventStream } from "../conversations/client";
import type { AgentStudioChatTurn } from "./agent-studio-evals-pane";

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

export async function runGuardedAction(
  busy: () => boolean,
  setBusy: (value: boolean) => void,
  setError: (message: string) => void,
  action: () => Promise<void>,
  resetBusyOnSuccess = true,
): Promise<void> {
  if (busy()) return;
  setBusy(true);
  setError("");
  let succeeded = false;
  try {
    await action();
    succeeded = true;
  } catch (cause) {
    setError(errorText(cause));
  } finally {
    if (!succeeded || resetBusyOnSuccess) setBusy(false);
  }
}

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

export function speakPreviewText(raw: string, language?: string | null, onDone?: () => void): void {
  const synth = typeof window !== "undefined" ? window.speechSynthesis : undefined;
  const clean = raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`#>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);
  if (!synth || !clean) {
    onDone?.();
    return;
  }
  synth.cancel();
  const utterance = new SpeechSynthesisUtterance(clean);
  if (language && language !== "auto") utterance.lang = language;
  utterance.onend = () => onDone?.();
  utterance.onerror = () => onDone?.();
  synth.speak(utterance);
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

export function hydrateThreadTurns(
  runs: readonly ProjectAgentRunView[],
  tid: string,
): AgentStudioChatTurn[] {
  return runs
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
}

export function buildIntegratePrompt(input: {
  name: string;
  description: string;
  instructions: string;
  modelId: string;
  defaultModelId: string | null;
  integrateMode: "auto" | "folder";
  integrateFolder: string;
  skills: readonly ProjectAgentSkill[];
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
  evals: readonly ProjectAgentEvalView[];
}): { title: string; prompt: string } {
  const slug = slugifyAgentName(input.name);
  const targetHint =
    input.integrateMode === "folder" && input.integrateFolder
      ? `Place the Mastra setup inside \`${input.integrateFolder}/src/mastra/\` (using \`${input.integrateFolder}/src/mastra/agents/${slug}/\`).`
      : `Inspect the repository structure and place \`src/mastra/agents/${slug}/\` where it fits the architecture best (e.g. inside the relevant backend app/package in a monorepo, or \`src/mastra/\` in a single-package repo).`;

  const section = (heading: string, body: string) => (body ? `\n\n${heading}:\n${body}` : "");
  return {
    title: `Integrate agent: ${input.name}`,
    prompt: [
      `Integrate the project agent **${input.name}** (\`${slug}\`) into this repository using \`@mastra/core\`.`,
      targetHint,
      "",
      `Description: ${input.description || "N/A"}`,
      `Model: ${input.modelId || input.defaultModelId || "project default"}`,
      "",
      "System instructions (`instructions.md`):",
      "```markdown",
      input.instructions,
      "```",
      section(
        "Skills",
        input.skills.map((s) => `- **${s.name}**: ${s.content.slice(0, 600)}`).join("\n"),
      ),
      section(
        `Knowledge files (${input.knowledgeDocs.length})`,
        input.knowledgeDocs.map((d) => `- **${d.name}**:\n${d.content.slice(0, 1200)}`).join("\n"),
      ),
      section(
        `Eval cases (${input.evals.length}) for \`evals.json\``,
        input.evals.length > 0
          ? JSON.stringify(
              input.evals.map((e) => ({ name: e.name, prompt: e.prompt, expected: e.expected })),
              null,
              2,
            )
          : "",
      ),
      "",
      "Create standard file-based Mastra files (`config.ts`, `instructions.md`, sibling `skills/`, `knowledge/`, `evals.json`) plus `<mastraRoot>/index.ts` and `<mastraRoot>/telemetry.ts` (if missing) pre-wired to Kabiro's OTLP/HTTP JSON `/v1/traces` intake via `KABIRO_OTEL_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT` (tagging `gen_ai.agent.name` and `gen_ai.prompt.version` — never hardcoding secret hook URLs in Git). Install `@mastra/core` if missing, wire the agent cleanly into the project's existing server/API/workflow structure, add an automated test running the `evals.json` checks, and verify build & tests pass.",
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

type SsePayload =
  | { type: "delta"; text: string }
  | { type: "step"; step: ProjectAgentRunStep }
  | { type: "done"; run: ProjectAgentRunView }
  | { type: "error"; message: string };

function sseJsonStream(body: ReadableStream<Uint8Array>): ReadableStream<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  return body.pipeThrough(
    new TransformStream<Uint8Array, unknown>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let idx = buffer.indexOf("\n\n"); idx !== -1; idx = buffer.indexOf("\n\n")) {
          const data = buffer
            .slice(0, idx)
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          buffer = buffer.slice(idx + 2);
          if (!data) continue;
          try {
            controller.enqueue(JSON.parse(data));
          } catch {
            // Ignore malformed SSE comment/keepalive frames.
          }
        }
      },
    }),
  );
}

function parseSsePayload(value: unknown): { success: true; data: SsePayload | null } {
  if (!value || typeof value !== "object") return { success: true, data: null };
  const record = value as Record<string, unknown>;
  if (
    record["type"] === "delta" ||
    record["type"] === "step" ||
    record["type"] === "done" ||
    record["type"] === "error"
  )
    return { success: true, data: record as SsePayload };
  return { success: true, data: null };
}

export async function streamAgentChatTurn(input: {
  projectID: string;
  agentID: string;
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
        `/api/project-agents/${encodeURIComponent(input.projectID)}/agents/${encodeURIComponent(input.agentID)}/chat/stream`,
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
      return sseJsonStream(response.body) as ReadableStream<SsePayload | null>;
    },
    parse: parseSsePayload,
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

export type ParsedEvalCase = { name: string; prompt: string; expected: string };
export type EvalImportParseResult =
  | { ok: true; cases: readonly ParsedEvalCase[] }
  | { ok: false; error: string };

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

function validateEvalRows(
  rows: readonly { name: unknown; prompt: unknown; expected: unknown }[],
  rowNumber: (index: number) => number,
  emptyError: string,
  rowError: (rowNum: number, missingType: boolean) => string,
): EvalImportParseResult {
  if (rows.length === 0) return { ok: false, error: emptyError };
  if (rows.length > MAX_IMPORT_EVAL_CASES) {
    return {
      ok: false,
      error: `Import supports up to ${MAX_IMPORT_EVAL_CASES} test cases at once.`,
    };
  }
  const cases: ParsedEvalCase[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i];
    if (
      typeof raw?.name !== "string" ||
      typeof raw.prompt !== "string" ||
      typeof raw.expected !== "string"
    ) {
      return { ok: false, error: rowError(rowNumber(i), true) };
    }
    const name = raw.name.trim().slice(0, 120);
    const prompt = raw.prompt.trim().slice(0, 4000);
    const expected = raw.expected.trim().slice(0, 4000);
    if (!name || !prompt || !expected) return { ok: false, error: rowError(rowNumber(i), false) };
    cases.push({ name, prompt, expected });
  }
  return { ok: true, cases };
}

function parseEvalImportJson(text: string): EvalImportParseResult {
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
  if (!list) {
    return { ok: false, error: "Expected a JSON array of { name, prompt, expected } objects." };
  }
  const rows = list.map((item) => {
    const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    return { name: rec?.["name"], prompt: rec?.["prompt"], expected: rec?.["expected"] };
  });
  return validateEvalRows(
    rows,
    (i) => i + 1,
    "No test cases found.",
    (n, missingType) =>
      `Row ${n} must include ${missingType ? "" : "non-empty "}name, prompt, and expected.`,
  );
}

function parseEvalImportCsv(text: string): EvalImportParseResult {
  const rows = parseCsvRows(text);
  if (rows.length === 0) return { ok: false, error: "No test cases found." };
  const header = (rows[0] ?? []).map((cell) => cell.trim().toLowerCase());
  const cols = [
    header.findIndex((c) => c === "name" || c === "title" || c === "test"),
    header.findIndex((c) => c === "prompt" || c === "input" || c === "message"),
    header.findIndex((c) => c === "expected" || c === "expectation" || c === "criteria"),
  ];
  const hasHeader = cols.every((idx) => idx !== -1);
  const [nameCol, promptCol, expectedCol] = hasHeader ? cols : [0, 1, 2];
  const startRow = hasHeader ? 1 : 0;
  return validateEvalRows(
    rows.slice(startRow).map((cells) => ({
      name: cells[nameCol ?? 0] ?? "",
      prompt: cells[promptCol ?? 1] ?? "",
      expected: cells[expectedCol ?? 2] ?? "",
    })),
    (i) => i + 1 + startRow,
    "No test cases found after header row.",
    (n) => `Row ${n} must include name, prompt, and expected columns.`,
  );
}

export function parseEvalImportText(raw: string): EvalImportParseResult {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) return { ok: false, error: "Paste JSON or CSV rows to import." };
  return text.startsWith("[") || text.startsWith("{")
    ? parseEvalImportJson(text)
    : parseEvalImportCsv(text);
}
