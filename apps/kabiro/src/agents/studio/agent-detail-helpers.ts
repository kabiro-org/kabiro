import {
  type AgentReasoningEffort,
  MASTRA_CHANNEL_CATALOG,
  MASTRA_VOICE_PROVIDERS,
  type ProjectAgentCapabilities,
  type ProjectAgentChatMessage,
  type ProjectAgentEvalView,
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type ProjectAgentSkill,
  type RepoToolSummary,
  type RepoWorkflowNode,
  type RepoWorkflowSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { plainErrorMessage } from "../../shared/command-error";
import type { AgentStudioChatTurn } from "./agent-studio-evals-pane";

export function errorText(cause: unknown): string {
  return plainErrorMessage(cause instanceof Error ? cause.message : String(cause));
}

export function toggleListItem<T>(items: readonly T[], value: T): T[] {
  return items.includes(value) ? items.filter((item) => item !== value) : [...items, value];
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

/**
 * Rough model-tier USD pricing per 1M tokens for quick prompt-regression cost visibility.
 */
function pricingPerMillionTokens(modelId?: string | null): { input: number; output: number } {
  const normalized = (modelId ?? "").toLowerCase();
  if (/(?:mini|nano|haiku|flash|small|lite)/.test(normalized)) {
    return { input: 0.4, output: 1.6 };
  }
  if (/(?:opus|o1|o3|pro|ultra)/.test(normalized)) {
    return { input: 10, output: 30 };
  }
  return { input: 3, output: 12 };
}

/**
 * Estimates USD cost per 1,000 runs from average input/output tokens and optional model hint.
 * Returns null when token counts are absent or both zero.
 */
export function estimateCostPer1kRuns(input: {
  avgInputTokens: number | null;
  avgOutputTokens: number | null;
  modelId?: string | null | undefined;
}): { usdPer1k: number; label: string } | null {
  if (input.avgInputTokens === null && input.avgOutputTokens === null) return null;
  const inTokens = Math.max(0, input.avgInputTokens ?? 0);
  const outTokens = Math.max(0, input.avgOutputTokens ?? 0);
  if (inTokens === 0 && outTokens === 0) return null;
  const pricing = pricingPerMillionTokens(input.modelId);
  const usdPer1k = (inTokens / 1000) * pricing.input + (outTokens / 1000) * pricing.output;
  const formatted = usdPer1k < 0.01 ? "<$0.01" : `~$${usdPer1k.toFixed(2)}`;
  return {
    usdPer1k,
    label: `${formatted} / 1k`,
  };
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

export const NODE_WIDTH = 248;
export const NODE_HEIGHT = 84;
const LAYER_GAP_X = 368;
const ROW_GAP_Y = 122;
const PAD_X = 48;
const PAD_Y = 48;

export type PositionedNode = {
  node: RepoWorkflowNode;
  x: number;
  y: number;
  layer: number;
};

export type GraphEdge = {
  id: string;
  from: PositionedNode;
  to: PositionedNode;
  label?: string | undefined;
};

export function cubicPoint(tVal: number, p0: number, p1: number, p2: number, p3: number): number {
  const u = 1 - tVal;
  return (
    u * u * u * p0 + 3 * u * u * tVal * p1 + 3 * u * tVal * tVal * p2 + tVal * tVal * tVal * p3
  );
}

function computeDepthLayers(
  nodes: readonly RepoWorkflowNode[],
  nodeMap: ReadonlyMap<string, RepoWorkflowNode>,
  incoming: ReadonlyMap<string, string[]>,
): Map<number, RepoWorkflowNode[]> {
  const depthMap = new Map<string, number>();
  const roots = nodes.filter((n) => (incoming.get(n.id)?.length ?? 0) === 0);
  for (const root of roots.length > 0 ? roots : nodes.slice(0, 1)) depthMap.set(root.id, 0);

  const relaxOnce = () => {
    let changed = false;
    for (const node of nodes) {
      const currentDepth = depthMap.get(node.id);
      if (currentDepth === undefined) continue;
      for (const nextId of node.nextIds) {
        if (!nodeMap.has(nextId) || nextId === node.id) continue;
        const proposed = currentDepth + 1;
        if (proposed > (depthMap.get(nextId) ?? -1) && proposed <= nodes.length) {
          depthMap.set(nextId, proposed);
          changed = true;
        }
      }
    }
    return changed;
  };
  for (let iter = 0; iter < Math.max(nodes.length * 3, 12) && relaxOnce(); iter += 1) {}

  let fallbackDepth = Math.max(0, ...depthMap.values());
  for (const node of nodes) if (!depthMap.has(node.id)) depthMap.set(node.id, ++fallbackDepth);

  const layers = new Map<number, RepoWorkflowNode[]>();
  for (const node of nodes) {
    const d = depthMap.get(node.id) ?? 0;
    const list = layers.get(d) ?? [];
    list.push(node);
    layers.set(d, list);
  }
  return layers;
}

export function layoutWorkflowHorizontalDAG(nodes: readonly RepoWorkflowNode[]): {
  positioned: PositionedNode[];
  edges: GraphEdge[];
  width: number;
  height: number;
} {
  if (nodes.length === 0) return { positioned: [], edges: [], width: 480, height: 240 };

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const n of nodes) {
    for (const target of n.nextIds) if (nodeMap.has(target)) incoming.get(target)?.push(n.id);
  }

  const layers = computeDepthLayers(nodes, nodeMap, incoming);
  const sortedDepths = [...layers.keys()].sort((a, b) => a - b);
  const maxRows = Math.max(1, ...sortedDepths.map((d) => layers.get(d)?.length ?? 1));
  const width = Math.max(640, PAD_X * 2 + (sortedDepths.length - 1) * LAYER_GAP_X + NODE_WIDTH);
  const height = Math.max(340, PAD_Y * 2 + (maxRows - 1) * ROW_GAP_Y + NODE_HEIGHT);

  const positioned: PositionedNode[] = [];
  const posById = new Map<string, PositionedNode>();
  const avgPredY = (id: string) => {
    const ys = (incoming.get(id) ?? [])
      .map((pid) => posById.get(pid)?.y)
      .filter((v): v is number => v !== undefined);
    return ys.length > 0 ? ys.reduce((acc, v) => acc + v, 0) / ys.length : 0;
  };

  sortedDepths.forEach((depth, colIdx) => {
    const layerNodes = [...(layers.get(depth) ?? [])];
    if (colIdx > 0 && layerNodes.length > 1) {
      layerNodes.sort((a, b) => avgPredY(a.id) - avgPredY(b.id));
    }
    const startY = Math.max(
      PAD_Y,
      (height - ((layerNodes.length - 1) * ROW_GAP_Y + NODE_HEIGHT)) / 2,
    );
    layerNodes.forEach((node, rowIdx) => {
      const item: PositionedNode = {
        node,
        x: PAD_X + colIdx * LAYER_GAP_X,
        y: startY + rowIdx * ROW_GAP_Y,
        layer: colIdx,
      };
      positioned.push(item);
      posById.set(node.id, item);
    });
  });

  const edges: GraphEdge[] = positioned.flatMap((item) =>
    item.node.nextIds.flatMap((nextId) => {
      const target = posById.get(nextId);
      return target
        ? [
            {
              id: `${item.node.id}->${target.node.id}`,
              from: item,
              to: target,
              label: item.node.edgeLabels?.[nextId],
            },
          ]
        : [];
    }),
  );

  return { positioned, edges, width, height };
}

export type AgentFlowInput = {
  agentName: string;
  agentSlug: string;
  modelLabel: string;
  reasoningEffort: "" | AgentReasoningEffort;
  capabilities: ProjectAgentCapabilities;
  repoTools: readonly RepoToolSummary[];
  subAgentNames: readonly string[];
  knowledgeCount: number;
  evalCount: number;
  repoWorkflows: readonly RepoWorkflowSummary[];
};

export type UnifiedAgentFlow = {
  nodes: RepoWorkflowNode[];
  isRealWorkflow: boolean;
  workflow?: RepoWorkflowSummary | undefined;
};

function buildFlowChannelNodes(
  caps: ProjectAgentCapabilities,
  nextIds: readonly string[],
): RepoWorkflowNode[] {
  const entries: Array<{ id: string; label: string; description: string }> = [];
  const hasExplicitWeb = caps.channels.some((c) => c.enabled && c.kind === "web");
  if (hasExplicitWeb || caps.channels.filter((c) => c.enabled).length === 0) {
    entries.push({ id: "__channel__:web", label: "Web Chat", description: "Interactive chat" });
  }
  if (caps.voice && caps.voice.mode !== "off") {
    const provider =
      caps.voice.mode === "realtime"
        ? MASTRA_VOICE_PROVIDERS.find(
            (p) => p.id === (caps.voice?.provider ?? "google-gemini-live"),
          )?.label
        : `${caps.voice.inputProvider ?? "STT"} ↔ ${caps.voice.outputProvider ?? "TTS"}`;
    entries.push({
      id: "__channel__:voice",
      label: caps.voice.speaker ? `Voice · ${caps.voice.speaker}` : "Voice",
      description: provider ?? caps.voice.mode,
    });
  }
  for (const ch of caps.channels) {
    if (!ch.enabled || ch.kind === "web") continue;
    const meta = MASTRA_CHANNEL_CATALOG.find((c) => c.kind === ch.kind);
    entries.push({
      id: `__channel__:${ch.kind}`,
      label: meta?.label ?? ch.kind,
      description: meta?.description ?? "Messaging channel",
    });
  }
  if (caps.a2a.enabled) {
    entries.push({ id: "__channel__:a2a", label: "A2A", description: "Agent-to-Agent protocol" });
  }
  if (caps.schedules.length > 0) {
    entries.push({
      id: "__channel__:schedules",
      label: `${caps.schedules.length} Schedule${caps.schedules.length === 1 ? "" : "s"}`,
      description: caps.schedules[0]?.cron ?? "Cron trigger",
    });
  }
  return entries.map((entry) => ({
    id: entry.id,
    label: entry.label,
    description: entry.description,
    kind: "start",
    nextIds: [...nextIds],
  }));
}

function summarizeFlowGuardrails(caps: ProjectAgentCapabilities): string | null {
  const parts: string[] = [];
  if (caps.guardrails.promptInjection) parts.push("Injection");
  if (caps.guardrails.pii.length > 0) parts.push(`PII (${caps.guardrails.pii.length})`);
  for (const proc of caps.guardrails.customProcessors) parts.push(proc);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function findLinkedWorkflowForAgent(
  agentSlug: string,
  repoWorkflows: readonly RepoWorkflowSummary[],
): RepoWorkflowSummary | undefined {
  const norm = slugifyAgentName(agentSlug);
  return repoWorkflows.find((wf) =>
    wf.nodes.some((n) => n.referencedAgentId && slugifyAgentName(n.referencedAgentId) === norm),
  );
}

/**
 * Produces one unified horizontal flow graph for an Agent:
 * - If a real Mastra workflow in the repo references this agent, renders that real DAG
 *   enriched with the agent's active channels & model metadata.
 * - Otherwise synthesizes a clean, live horizontal flow from the agent's configuration
 *   (Channels -> [Guardrails] -> Agent -> [Tools/MCPs] -> Output).
 */
export function buildUnifiedAgentFlow(input: AgentFlowInput): UnifiedAgentFlow {
  const reasoningLabel = input.reasoningEffort || "auto";
  const agentDesc = `${input.modelLabel} · reasoning: ${reasoningLabel}`;

  const linked = findLinkedWorkflowForAgent(input.agentSlug, input.repoWorkflows);
  if (linked) {
    const normSlug = slugifyAgentName(input.agentSlug);
    const startNode = linked.nodes.find((n) => n.kind === "start");
    const nonStartNodes = linked.nodes
      .filter((n) => n.kind !== "start")
      .map((node): RepoWorkflowNode => {
        if (
          node.kind === "agent" &&
          node.referencedAgentId &&
          slugifyAgentName(node.referencedAgentId) === normSlug
        ) {
          return { ...node, description: agentDesc };
        }
        return node;
      });
    const entryTargets = startNode?.nextIds.length
      ? startNode.nextIds
      : nonStartNodes[0]
        ? [nonStartNodes[0].id]
        : [];
    const channelNodes = buildFlowChannelNodes(input.capabilities, entryTargets);
    return { nodes: [...channelNodes, ...nonStartNodes], isRealWorkflow: true, workflow: linked };
  }

  const nodes: RepoWorkflowNode[] = [];
  const guardrailsSummary = summarizeFlowGuardrails(input.capabilities);

  const activeToolLabels: Array<{ id: string; label: string; desc: string }> = [
    ...input.capabilities.tools.map((id) => {
      const meta = input.repoTools.find((tool) => tool.id === id);
      return { id: `__tool__:${id}`, label: meta?.name ?? id, desc: meta?.description || "Tool" };
    }),
    ...input.capabilities.mcpServers
      .filter((srv) => srv.enabled)
      .map((srv) => ({
        id: `__mcp__:${srv.id}`,
        label: srv.name,
        desc: `MCP · ${srv.url.replace(/^https?:\/\//i, "")}`,
      })),
    ...input.subAgentNames.map((name, idx) => ({
      id: `__sub__:${idx}`,
      label: name,
      desc: "Sub-agent",
    })),
  ];

  const visibleTools = activeToolLabels.slice(0, 4);
  if (activeToolLabels.length > 4) {
    visibleTools.push({
      id: "__tools_more__",
      label: `+${activeToolLabels.length - 4} more`,
      desc: "Tools & MCPs",
    });
  }

  const afterChannels = guardrailsSummary ? "__guardrails__" : "__agent__";
  nodes.push(...buildFlowChannelNodes(input.capabilities, [afterChannels]));

  if (guardrailsSummary) {
    nodes.push({
      id: "__guardrails__",
      label: "Guardrails",
      description: guardrailsSummary,
      kind: "step",
      nextIds: ["__agent__"],
    });
  }

  const afterAgent = visibleTools.length > 0 ? visibleTools.map((tool) => tool.id) : ["__output__"];
  nodes.push({
    id: "__agent__",
    label: input.agentName || "Agent",
    description: agentDesc,
    kind: "agent",
    referencedAgentId: input.agentSlug,
    nextIds: afterAgent,
  });

  for (const tool of visibleTools) {
    nodes.push({
      id: tool.id,
      label: tool.label,
      description: tool.desc,
      kind: "tool",
      nextIds: ["__output__"],
    });
  }

  const outputParts: string[] = [];
  if (input.knowledgeCount > 0) outputParts.push(`${input.knowledgeCount} docs`);
  if (input.capabilities.scorers.length > 0) {
    outputParts.push(`${input.capabilities.scorers.length} scorers`);
  }
  if (input.evalCount > 0) outputParts.push(`${input.evalCount} tests`);

  nodes.push({
    id: "__output__",
    label: "Output",
    description: outputParts.join(" · ") || "Verified response",
    kind: "end",
    nextIds: [],
  });

  return { nodes, isRealWorkflow: false };
}
