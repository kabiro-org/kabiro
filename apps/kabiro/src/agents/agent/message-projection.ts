import {
  plainErrorMessage,
  plainFailureMessage,
  unreachableMessage,
} from "../../shared/command-error";
import { asRecord } from "../models/inference-contracts";
import type { AgentTodoItem } from "./contracts";

export function truncateUtf8(text: string, maxBytes: number, notice: string) {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes - Buffer.byteLength(notice);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString() + notice;
}

export const bounded = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;

export function readableError(value: unknown, context?: "tool" | "browser") {
  const obj = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  const data =
    obj?.["data"] && typeof obj["data"] === "object"
      ? (obj["data"] as Record<string, unknown>)
      : null;
  const raw =
    value instanceof Error
      ? value.message
      : typeof obj?.["message"] === "string"
        ? obj["message"]
        : typeof data?.["message"] === "string"
          ? data["message"]
          : typeof value === "string"
            ? value
            : "The agent stopped unexpectedly. Your work is safe. Retry to continue.";
  const failure = plainFailureMessage(raw);
  if (!context || raw.startsWith("Kabiro Coding allowance paused subsequent inference."))
    return failure;
  const plain = plainErrorMessage(raw);
  if (
    failure !== plain ||
    plain === unreachableMessage ||
    (plain === raw &&
      /\bmcp\b.*(?:connect|transport)|\bconnection (?:closed|failed|failure)\b|\bnot connected\b/i.test(
        raw,
      ))
  )
    return context === "browser"
      ? "Kabiro could not confirm the browser tool result. Check the browser connection and inspect the App before another UI action. Do not replay an unconfirmed UI mutation."
      : "Kabiro could not confirm the tool result. Check the tool connection and its current state before another action.";
  return plain;
}

type ActivityNavigation = { path: string; diff?: string; truncated?: boolean };
type ActivityStatus = "pending" | "streaming" | "running" | "completed" | "error";

export type AgentProjectedMessage = {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  at: number;
  truncated?: boolean;
  activity?: {
    name: string;
    status: ActivityStatus;
    detail?: string;
    truncated?: boolean;
    navigation?: ActivityNavigation;
  };
};

export type RawOpenCodeMessage = {
  id: string;
  type?: string;
  role?: string;
  text?: string;
  time?: { created?: number; completed?: number; ran?: number };
  error?: { message?: string; name?: string; data?: { message?: string } };
  metadata?: Record<string, unknown>;
  content?: ReadonlyArray<Record<string, unknown>>;
  parts?: ReadonlyArray<Record<string, unknown>>;
  status?: string;
  exit?: number | string;
  output?: { output?: string };
  command?: string;
};

type ExtractedTool = {
  id?: string;
  name: string;
  status: string;
  hasState: boolean;
  input?: unknown;
  filePath?: string;
  content?: ReadonlyArray<{ type?: unknown; text?: unknown }>;
  output?: string;
  metadata?: Record<string, unknown>;
  error?: unknown;
  createdAt?: number;
};

const ACTIVITY_STATUSES = new Set<ActivityStatus>([
  "pending",
  "streaming",
  "running",
  "completed",
  "error",
]);
const TODO_STATUS: Record<string, AgentTodoItem["status"]> = {
  done: "completed",
  complete: "completed",
  completed: "completed",
  in_progress: "in_progress",
  "in-progress": "in_progress",
  cancelled: "cancelled",
  canceled: "cancelled",
  skipped: "cancelled",
};
const asStr = (v: unknown) => (typeof v === "string" ? v : undefined);
const isTodoTool = (n: string) =>
  /(?:^|_)(?:todowrite|todo_write|update_plan)$/.test(n.toLowerCase());
const objStr = (v: unknown, k: string) => {
  const s = asRecord(v)?.[k];
  return typeof s === "string" && s.trim() ? s.trim() : null;
};

function extractTool(part: Record<string, unknown>): ExtractedTool | null {
  const name = asStr(part["name"]) ?? asStr(part["tool"]);
  if (!name) return null;
  const st = asRecord(part["state"]);
  const [id, created, metadata] = [
    asStr(part["id"]),
    asRecord(part["time"])?.["created"],
    asRecord(st?.["metadata"]),
  ];
  const filePath = objStr(st?.["input"], "filePath") ?? objStr(st?.["input"], "path");
  const rawOutput = asStr(st?.["output"]);
  return {
    ...(id && { id }),
    name,
    status: asStr(st?.["status"]) ?? "completed",
    hasState: Boolean(st),
    ...(st?.["input"] !== undefined && { input: st["input"] }),
    ...(filePath && { filePath }),
    ...(rawOutput && { output: rawOutput }),
    ...(Array.isArray(st?.["content"]) && { content: st["content"] }),
    ...(metadata && { metadata }),
    ...(st?.["error"] !== undefined && { error: st["error"] }),
    ...(typeof created === "number" && { createdAt: created }),
  };
}

function extractMessageTokens(item: RawOpenCodeMessage): number {
  const fromUsage = (raw: unknown): number => {
    const u = asRecord(raw);
    if (!u) return 0;
    const inp =
      typeof u["input"] === "number"
        ? u["input"]
        : typeof u["inputTokens"] === "number"
          ? u["inputTokens"]
          : 0;
    const out =
      typeof u["output"] === "number"
        ? u["output"]
        : typeof u["outputTokens"] === "number"
          ? u["outputTokens"]
          : 0;
    const cacheObj = asRecord(u["cache"]);
    const cacheRead =
      typeof cacheObj?.["read"] === "number"
        ? cacheObj["read"]
        : typeof u["cachedInputTokens"] === "number"
          ? u["cachedInputTokens"]
          : 0;
    return inp + out + cacheRead;
  };
  const top =
    fromUsage((item as Record<string, unknown>)["tokens"]) ||
    fromUsage((item as Record<string, unknown>)["usage"]);
  if (top > 0) return top;
  let latest = 0;
  for (const part of item.content ?? item.parts ?? []) {
    if (part["type"] === "step-finish") {
      const n = fromUsage(part["tokens"]) || fromUsage(part["usage"]);
      if (n > 0) latest = n;
    }
  }
  return latest;
}

export function extractOpenCodeMessageContent(item: RawOpenCodeMessage) {
  const role = item.type ?? item.role;
  if (role !== "user" && role !== "assistant") return null;
  const textParts = role === "user" && item.text?.trim() ? [item.text] : [];
  const reasoningParts: string[] = [];
  const tools: ExtractedTool[] = [];
  const blocks: Array<{ type: "text"; text: string } | { type: "tool"; tool: ExtractedTool }> = [];
  for (const part of item.content ?? item.parts ?? []) {
    if (part["type"] === "text" && typeof part["text"] === "string") {
      textParts.push(part["text"]);
      blocks.push({ type: "text", text: part["text"] });
    } else if (part["type"] === "reasoning" && typeof part["text"] === "string") {
      if (part["text"].trim()) reasoningParts.push(part["text"]);
    } else if (part["type"] === "tool") {
      const tool = extractTool(part);
      if (tool) {
        tools.push(tool);
        blocks.push({ type: "tool", tool });
      }
    }
  }
  const totalTokens = extractMessageTokens(item);
  return {
    role,
    textParts,
    reasoningParts,
    tools,
    blocks,
    errorText: item.error?.data?.message ?? item.error?.message ?? "",
    ...(totalTokens > 0 && { tokens: totalTokens }),
  };
}

export function activityNavigation(
  name: string,
  input: unknown,
  metadata: unknown,
  checkoutDirectory?: string,
): ActivityNavigation | undefined {
  const fields = asRecord(input);
  if (!["read", "write", "edit", "apply_patch"].includes(name) || !fields) return;
  const raw = fields["path"] ?? fields["file"] ?? fields["filePath"];
  if (typeof raw !== "string") return;
  const path =
    checkoutDirectory && raw.startsWith(`${checkoutDirectory}/`)
      ? raw.slice(checkoutDirectory.length + 1)
      : raw;
  if (
    !path ||
    path.length > 1000 ||
    path.startsWith("/") ||
    path.includes("://") ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars & backslashes in workspace paths
    /[\\\x00-\x1f\x7f]/.test(path) ||
    path
      .split("/")
      .some((p) => !p || p === "." || p === ".." || p === ".git" || p.startsWith(".kabiro-save-"))
  )
    return;
  const diff = asStr(asRecord(metadata)?.["diff"]);
  return {
    path,
    ...(diff && { diff: diff.slice(0, 64_000), ...(diff.length > 64_000 && { truncated: true }) }),
  };
}

export const navigationMessages = (messages: AgentProjectedMessage[], allowed: boolean) =>
  allowed
    ? messages
    : messages.map((m) => {
        if (!m.activity?.navigation) return m;
        const { navigation: _, ...activity } = m.activity;
        return { ...m, activity };
      });

export const readOpenCodePageMessages = (page: unknown): unknown[] =>
  Array.isArray(page)
    ? page
    : Array.isArray(asRecord(page)?.["data"])
      ? (asRecord(page)?.["data"] as unknown[])
      : [];

function parseTodoList(list: readonly unknown[]): AgentTodoItem[] {
  const [items, seen]: [AgentTodoItem[], Set<string>] = [[], new Set()];
  for (let i = 0; i < list.length && items.length < 30; i++) {
    const e = asRecord(list[i]);
    const text = e && (objStr(e, "content") ?? objStr(e, "text") ?? objStr(e, "step"));
    if (!text) continue;
    const base = bounded(objStr(e, "id") ?? `todo-${i + 1}`, 120);
    const id = seen.has(base) ? bounded(`${base}-${i + 1}`, 120) : base;
    seen.add(id);
    items.push({
      id,
      content: bounded(text, 400),
      status:
        typeof e["status"] === "string"
          ? (TODO_STATUS[e["status"].trim().toLowerCase()] ?? "pending")
          : "pending",
    });
  }
  return items;
}

export function extractOpenCodeTodos(page: unknown): AgentTodoItem[] {
  const assistantTools = readOpenCodePageMessages(page)
    .flatMap((entry, index) => {
      const raw = asRecord(entry) as RawOpenCodeMessage | null;
      const ex = raw ? extractOpenCodeMessageContent(raw) : null;
      return ex?.role === "assistant"
        ? [{ created: raw?.time?.created ?? 0, index, tools: ex.tools }]
        : [];
    })
    .sort((a, b) => a.created - b.created || a.index - b.index)
    .flatMap((m) => m.tools);
  let latest: AgentTodoItem[] = [];
  for (const t of assistantTools) {
    if (!isTodoTool(t.name) || t.status === "streaming" || t.status === "error") continue;
    const inp = asRecord(t.input);
    const list = Array.isArray(inp?.["todos"])
      ? inp["todos"]
      : Array.isArray(inp?.["plan"])
        ? inp["plan"]
        : null;
    if (list) latest = parseTodoList(list);
  }
  return latest;
}

function toolSummary(name: string, input: unknown) {
  if (isTodoTool(name)) return "Updated plan";
  const path = objStr(input, "path") ?? objStr(input, "file");
  const cmd = objStr(input, "command");
  const q = objStr(input, "query") ?? objStr(input, "pattern");
  if (["write", "edit", "apply_patch"].includes(name) && path) return `Updated ${path}`;
  if (name === "read" && path) return `Read ${path}`;
  if (["bash", "shell"].includes(name) && cmd) return cmd;
  if (["grep", "glob", "search"].includes(name) && q) return `Searched for ${q}`;
  return name.replaceAll("_", " ");
}

const makeToolMsg = (
  id: string,
  name: string,
  status: ActivityStatus,
  summary: string,
  at: number,
  detail?: { text: string; truncated: boolean } | null,
  navigation?: ActivityNavigation,
): AgentProjectedMessage => ({
  id,
  role: "tool",
  text: bounded(summary, 500),
  at,
  activity: {
    name,
    status,
    ...(detail && { detail: detail.text }),
    ...((summary.length > 500 || detail?.truncated) && { truncated: true }),
    ...(navigation && { navigation }),
  },
});

function projectToolPart(
  messageID: string,
  tool: ExtractedTool,
  ordinal: number,
  checkoutDirectory?: string,
): AgentProjectedMessage[] {
  if (
    !tool.hasState ||
    tool.createdAt === undefined ||
    !ACTIVITY_STATUSES.has(tool.status as ActivityStatus)
  )
    return [];
  const status = tool.status as ActivityStatus;
  const browserAction = tool.name.startsWith("kabiro_browser_browser_")
    ? tool.name.slice(23)
    : undefined;
  const input = status === "streaming" ? null : tool.input;
  const output = tool.content
    ?.filter((i) => i.type === "text" && typeof i.text === "string" && i.text.trim())
    .map((i) => (i.text as string).trim())
    .join("\n");
  const errText =
    !output && status === "error" && tool.error
      ? readableError(tool.error, browserAction ? "browser" : "tool")
      : "";
  const detail = output
    ? { text: bounded(output, 4_000), truncated: output.length > 4_000 }
    : errText
      ? { text: bounded(errText, 1_000), truncated: errText.length > 1_000 }
      : null;
  return [
    makeToolMsg(
      `${messageID}:tool:${tool.id ?? ordinal}`,
      browserAction ? "browser" : tool.name,
      status,
      toolSummary(browserAction ?? tool.name, input),
      tool.createdAt,
      detail,
      status === "completed"
        ? activityNavigation(tool.name, input, tool.metadata, checkoutDirectory)
        : undefined,
    ),
  ];
}

function projectSingle(
  item: RawOpenCodeMessage,
  admittedInputs?: ReadonlyMap<string, string | null>,
  checkoutDirectory?: string,
): AgentProjectedMessage[] {
  const created = item.time?.created;
  if (typeof item.id !== "string" || typeof created !== "number") return [];
  if (item.type === "shell" && item.command) {
    const status: ActivityStatus =
      item.status === "running"
        ? "running"
        : item.status === "exited" && item.exit === 0
          ? "completed"
          : "error";
    const detail = item.output?.output?.trim();
    return [
      makeToolMsg(
        item.id,
        "shell",
        status,
        item.command,
        created,
        detail ? { text: bounded(detail, 4_000), truncated: detail.length > 4_000 } : null,
      ),
    ];
  }
  const ex = extractOpenCodeMessageContent(item);
  if (!ex) return [];
  if (ex.role === "user") {
    if (typeof item.text !== "string") return [];
    const admitted = admittedInputs?.get(item.id) ?? asStr(item.metadata?.["kabiroUserText"]);
    if (
      admitted === null ||
      (admitted === undefined && item.metadata?.["kabiroBootstrap"] === true)
    )
      return [];
    return [
      { id: item.id, role: "user", text: bounded(admitted ?? item.text, 8_000), at: created },
    ];
  }
  let [textOrd, toolOrd] = [0, 0];
  return ex.blocks.flatMap<AgentProjectedMessage>((b) =>
    b.type === "text"
      ? b.text.trim()
        ? [
            {
              id: `${item.id}:text:${textOrd++}`,
              role: "assistant",
              text: bounded(b.text, 8_000),
              at: created,
              ...(b.text.length > 8_000 && { truncated: true }),
            },
          ]
        : []
      : projectToolPart(item.id, b.tool, toolOrd++, checkoutDirectory),
  );
}

export const projectMessages = (
  messages: unknown,
  admittedInputs?: ReadonlyMap<string, string | null>,
  checkoutDirectory?: string,
): AgentProjectedMessage[] =>
  readOpenCodePageMessages(messages)
    .filter((v): v is RawOpenCodeMessage => Boolean(v && typeof v === "object"))
    .slice(0, 100)
    .reverse()
    .flatMap((m) => projectSingle(m, admittedInputs, checkoutDirectory));
