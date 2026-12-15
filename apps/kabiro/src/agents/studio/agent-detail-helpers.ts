import {
  type AgentEvalChecks,
  type ProjectAgentChatMessage,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type StudioEvalUpsert,
  agentEvalChecksSchema,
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

type SsePayload =
  | { type: "delta"; text: string }
  | { type: "step"; step: ProjectAgentRunStep }
  | { type: "done"; run: ProjectAgentRunView }
  | { type: "error"; message: string };

function sseJsonStream(body: ReadableStream<Uint8Array>): ReadableStream<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  const emitFrame = (frame: string, controller: TransformStreamDefaultController<unknown>) => {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data) return;
    try {
      controller.enqueue(JSON.parse(data));
    } catch {
      /* Ignore malformed SSE comment/keepalive frames. */
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, unknown>({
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

export type EvalImportParseResult =
  | { ok: true; cases: readonly StudioEvalUpsert[] }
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

function parseOptionalEvalExtras(raw: {
  id?: unknown;
  category?: unknown;
  followUps?: unknown;
  checks?: unknown;
}) {
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 100) : undefined;
  const category =
    typeof raw.category === "string" && raw.category.trim()
      ? raw.category.trim().slice(0, 80)
      : undefined;
  const followUps = Array.isArray(raw.followUps)
    ? raw.followUps
        .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
        .slice(0, 6)
    : undefined;
  let checks: AgentEvalChecks | undefined;
  if (raw.checks && typeof raw.checks === "object") {
    const parsed = agentEvalChecksSchema.safeParse(raw.checks);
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
  rows: readonly {
    id?: unknown;
    category?: unknown;
    name: unknown;
    prompt: unknown;
    followUps?: unknown;
    expected: unknown;
    checks?: unknown;
  }[],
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
  const cases: StudioEvalUpsert[] = [];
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
    cases.push({ name, prompt, expected, ...parseOptionalEvalExtras(raw) });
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
    return {
      id: rec?.["id"],
      category: rec?.["category"],
      name: rec?.["name"],
      prompt: rec?.["prompt"],
      followUps: rec?.["followUps"],
      expected: rec?.["expected"],
      checks: rec?.["checks"],
    };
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

export function parseEvalImportText(raw: string): EvalImportParseResult {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) return { ok: false, error: "Paste JSON or CSV rows to import." };
  return text.startsWith("[") || text.startsWith("{")
    ? parseEvalImportJson(text)
    : parseEvalImportCsv(text);
}

export const SANDBOX_CSP_META =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: https:; font-src data:; connect-src 'none'; form-action 'none'; navigate-to 'none';\">";

function findTagOpenEnd(html: string, start: number, pattern: RegExp): number {
  if (!pattern.test(html.slice(start, start + 6))) return -1;
  let quote: '"' | "'" | null = null;
  for (let i = start + 1; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i + 1;
  }
  return -1;
}

function skipHtmlComment(html: string, start: number): number {
  if (html[start + 4] === ">") return start + 5;
  if (html.startsWith("->", start + 4)) return start + 6;
  const end = html.indexOf("-->", start + 4);
  return end === -1 ? -1 : end + 3;
}

export function withSandboxCsp(html: string): string {
  let i = 0;
  let insertAfterLeading = 0;
  while (i < html.length) {
    while (i < html.length && /\s/.test(html[i] ?? "")) i += 1;
    if (i >= html.length) break;
    if (html.startsWith("<!--", i)) {
      const next = skipHtmlComment(html, i);
      if (next === -1) break;
      i = next;
      continue;
    }
    const doctypeNext = /^<!doctype\b/i.test(html.slice(i, i + 10)) ? html.indexOf(">", i + 9) : -1;
    const leadingNext =
      doctypeNext !== -1 ? doctypeNext + 1 : findTagOpenEnd(html, i, /^<html(?=[\s/>])/i);
    if (leadingNext !== -1) {
      i = insertAfterLeading = leadingNext;
      continue;
    }
    const headTagNext = findTagOpenEnd(html, i, /^<head(?=[\s/>])/i);
    if (headTagNext !== -1) {
      return `${html.slice(0, headTagNext)}${SANDBOX_CSP_META}${html.slice(headTagNext)}`;
    }
    break;
  }
  return insertAfterLeading > 0
    ? `${html.slice(0, insertAfterLeading)}${SANDBOX_CSP_META}${html.slice(insertAfterLeading)}`
    : `<!doctype html><html><head>${SANDBOX_CSP_META}</head><body>${html}</body></html>`;
}
