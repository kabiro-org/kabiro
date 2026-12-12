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
import type { AgentStudioChatTurn } from "./agent-studio-evals-pane";

export function errorText(cause: unknown): string {
  return plainErrorMessage(cause instanceof Error ? cause.message : String(cause));
}

export function totalRunTokens(
  inputTokens: number | null,
  outputTokens: number | null,
): number | undefined {
  return inputTokens !== null || outputTokens !== null
    ? (inputTokens ?? 0) + (outputTokens ?? 0)
    : undefined;
}

export function newChatThreadId(): string {
  return `thread-${crypto.randomUUID().slice(0, 8)}`;
}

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
  if (typeof window === "undefined") {
    onDone?.();
    return;
  }
  const synth = window.speechSynthesis;
  if (!synth || !raw.trim()) {
    onDone?.();
    return;
  }
  const clean = raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`#>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);
  if (!clean) {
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

export async function synthesizeAgentVoice(input: {
  projectID: string;
  agentID: string;
  text: string;
  speaker?: string | undefined;
  signal?: AbortSignal | undefined;
}): Promise<
  { source: "mastra"; mediaType: string; audioBase64: string } | { source: "unavailable" }
> {
  const clean = input.text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`#>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1500);
  if (!clean) return { source: "unavailable" };
  try {
    const response = await fetch(
      `/api/project-agents/${encodeURIComponent(input.projectID)}/agents/${encodeURIComponent(input.agentID)}/voice/speak`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: clean,
          ...(input.speaker ? { speaker: input.speaker } : {}),
        }),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    if (!response.ok) return { source: "unavailable" };
    const data = (await response.json().catch(() => null)) as {
      source?: string;
      mediaType?: string;
      audioBase64?: string;
    } | null;
    if (
      data?.source === "mastra" &&
      typeof data.mediaType === "string" &&
      typeof data.audioBase64 === "string" &&
      data.audioBase64.length > 0
    ) {
      return { source: "mastra", mediaType: data.mediaType, audioBase64: data.audioBase64 };
    }
    return { source: "unavailable" };
  } catch {
    return { source: "unavailable" };
  }
}

export function playBase64Audio(
  audioBase64: string,
  mediaType: string,
  onDone: () => void,
): () => void {
  if (typeof window === "undefined" || typeof Audio === "undefined") {
    onDone();
    return () => {};
  }
  const binary = atob(audioBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mediaType }));
  const audio = new Audio(blobUrl);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    audio.pause();
    audio.src = "";
    URL.revokeObjectURL(blobUrl);
    onDone();
  };
  audio.onended = cleanup;
  audio.onerror = cleanup;
  void audio.play().catch(cleanup);
  return cleanup;
}

export type ChatThreadSummary = {
  id: string;
  label: string;
  count: number;
  lastAt: string;
};

export function buildChatThreads(runs: readonly ProjectAgentRunView[]): ChatThreadSummary[] {
  const byId = new Map<string, ChatThreadSummary>();
  for (const run of runs) {
    const tid = run.threadId ?? "default";
    const existing = byId.get(tid);
    if (!existing) {
      byId.set(tid, {
        id: tid,
        label: run.inputText.slice(0, 42) || t("desktop.agentsChatThreadLabel"),
        count: 1,
        lastAt: run.createdAt,
      });
    } else {
      existing.count += 1;
      existing.lastAt = run.createdAt;
    }
  }
  return [...byId.values()].reverse();
}

export function hydrateThreadTurns(
  runs: readonly ProjectAgentRunView[],
  tid: string,
): AgentStudioChatTurn[] {
  const filtered = runs.filter((r) => (r.threadId ?? "default") === tid);
  const hydrated: AgentStudioChatTurn[] = [];
  for (const run of filtered) {
    hydrated.push(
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
    );
  }
  return hydrated;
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

  const skillLines =
    input.skills.length > 0
      ? `\n\nSkills:\n${input.skills
          .map((s) => `- **${s.name}**: ${s.content.slice(0, 600)}`)
          .join("\n")}`
      : "";
  const docLines =
    input.knowledgeDocs.length > 0
      ? `\n\nKnowledge files (${input.knowledgeDocs.length}):\n${input.knowledgeDocs
          .map((d) => `- **${d.name}**:\n${d.content.slice(0, 1200)}`)
          .join("\n")}`
      : "";
  const evalLines =
    input.evals.length > 0
      ? `\n\nEval cases (${input.evals.length}) for \`evals.json\`:\n${JSON.stringify(
          input.evals.map((e) => ({ name: e.name, prompt: e.prompt, expected: e.expected })),
          null,
          2,
        )}`
      : "";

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
      skillLines,
      docLines,
      evalLines,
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

function handleSseFrame(
  frame: string,
  handlers: {
    onDelta: (text: string) => void;
    onStep: (step: ProjectAgentRunStep) => void;
    onDone: (run: ProjectAgentRunView) => void;
  },
): string | null {
  const dataLines = frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  if (!dataLines.length) return null;
  let payload: SsePayload;
  try {
    payload = JSON.parse(dataLines.join("\n")) as SsePayload;
  } catch {
    return null;
  }
  if (payload.type === "delta") handlers.onDelta(payload.text);
  else if (payload.type === "step") handlers.onStep(payload.step);
  else if (payload.type === "done") handlers.onDone(payload.run);
  else if (payload.type === "error") return payload.message;
  return null;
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
  const response = await fetch(
    `/api/project-agents/${encodeURIComponent(input.projectID)}/agents/${encodeURIComponent(input.agentID)}/chat/stream`,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({
        threadId: input.threadId,
        message: input.message,
        history: input.history,
      }),
    },
  );
  if (!response.ok || !response.body) {
    const failure = await response.json().catch(() => null);
    throw new Error(
      failure &&
        typeof failure === "object" &&
        "error" in failure &&
        typeof failure.error === "string"
        ? failure.error
        : `Chat failed (${response.status}).`,
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let streamError: string | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary).trim();
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
      if (frame) streamError = handleSseFrame(frame, input) ?? streamError;
    }
  }

  if (streamError) throw new Error(streamError);
}

export type ParsedEvalCase = {
  name: string;
  prompt: string;
  expected: string;
};

export type EvalImportParseResult =
  | { ok: true; cases: readonly ParsedEvalCase[] }
  | { ok: false; error: string };

const MAX_IMPORT_EVAL_CASES = 100;

export function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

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
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      pushRow();
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) pushRow();
  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function normalizeEvalCase(raw: {
  name: string;
  prompt: string;
  expected: string;
}): ParsedEvalCase | null {
  const name = raw.name.trim().slice(0, 120);
  const prompt = raw.prompt.trim().slice(0, 4000);
  const expected = raw.expected.trim().slice(0, 4000);
  return name && prompt && expected ? { name, prompt, expected } : null;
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
  if (list.length === 0) return { ok: false, error: "No test cases found." };
  if (list.length > MAX_IMPORT_EVAL_CASES) {
    return {
      ok: false,
      error: `Import supports up to ${MAX_IMPORT_EVAL_CASES} test cases at once.`,
    };
  }

  const cases: ParsedEvalCase[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const rec =
      list[i] && typeof list[i] === "object" ? (list[i] as Record<string, unknown>) : null;
    if (
      typeof rec?.["name"] !== "string" ||
      typeof rec["prompt"] !== "string" ||
      typeof rec["expected"] !== "string"
    ) {
      return { ok: false, error: `Row ${i + 1} must include name, prompt, and expected.` };
    }
    const normalized = normalizeEvalCase({
      name: rec["name"],
      prompt: rec["prompt"],
      expected: rec["expected"],
    });
    if (!normalized) {
      return {
        ok: false,
        error: `Row ${i + 1} must include non-empty name, prompt, and expected.`,
      };
    }
    cases.push(normalized);
  }
  return { ok: true, cases };
}

function parseEvalImportCsv(text: string): EvalImportParseResult {
  const rows = parseCsvRows(text);
  if (rows.length === 0) return { ok: false, error: "No test cases found." };

  const header = (rows[0] ?? []).map((cell) => cell.trim().toLowerCase());
  const nameIdx = header.findIndex((c) => c === "name" || c === "title" || c === "test");
  const promptIdx = header.findIndex((c) => c === "prompt" || c === "input" || c === "message");
  const expectedIdx = header.findIndex(
    (c) => c === "expected" || c === "expectation" || c === "criteria",
  );
  const hasHeader = nameIdx !== -1 && promptIdx !== -1 && expectedIdx !== -1;
  const cols = hasHeader ? [nameIdx, promptIdx, expectedIdx] : [0, 1, 2];
  const startRow = hasHeader ? 1 : 0;
  const dataRows = rows.slice(startRow);
  if (dataRows.length === 0) return { ok: false, error: "No test cases found after header row." };
  if (dataRows.length > MAX_IMPORT_EVAL_CASES) {
    return {
      ok: false,
      error: `Import supports up to ${MAX_IMPORT_EVAL_CASES} test cases at once.`,
    };
  }

  const cases: ParsedEvalCase[] = [];
  for (let i = 0; i < dataRows.length; i += 1) {
    const cells = dataRows[i] ?? [];
    const normalized = normalizeEvalCase({
      name: cells[cols[0] ?? 0] ?? "",
      prompt: cells[cols[1] ?? 1] ?? "",
      expected: cells[cols[2] ?? 2] ?? "",
    });
    if (!normalized) {
      return {
        ok: false,
        error: `Row ${i + 1 + startRow} must include name, prompt, and expected columns.`,
      };
    }
    cases.push(normalized);
  }
  return { ok: true, cases };
}

/**
 * Parses a batch of agent eval test cases from either a JSON array
 * (`[{ name, prompt, expected }]`) or CSV text (`name,prompt,expected` with optional header
 * and RFC-4180 quoted fields).
 */
export function parseEvalImportText(raw: string): EvalImportParseResult {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) return { ok: false, error: "Paste JSON or CSV rows to import." };
  if (text.startsWith("[") || text.startsWith("{")) return parseEvalImportJson(text);
  return parseEvalImportCsv(text);
}
