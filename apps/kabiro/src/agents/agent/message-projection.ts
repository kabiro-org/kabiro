import type { PersonalCodingMessage, PersonalCodingTool } from "../../coding/workspace/contracts";
import {
  plainErrorMessage,
  plainFailureMessage,
  unreachableMessage,
} from "../../shared/command-error";
import { asRecord } from "../models/inference-contracts";
import type { AgentMessage, AgentTodoItem } from "./contracts";

export function truncateUtf8(text: string, maxBytes: number, notice: string) {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes - Buffer.byteLength(notice);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString() + notice;
}

export const bounded = (value: string, limit: number) =>
  value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;

const capTrimmed = (raw: unknown, max = 6_000): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim();
  return !t ? undefined : t.length <= max ? t : `${t.slice(0, max)}\n…`;
};

const asStr = (v: unknown) => (typeof v === "string" ? v : undefined);
const objStr = (v: unknown, k: string) => {
  const s = asRecord(v)?.[k];
  return typeof s === "string" && s.trim() ? s.trim() : null;
};

export function readableError(value: unknown, context?: "tool" | "browser") {
  const obj = asRecord(value);
  const raw =
    value instanceof Error
      ? value.message
      : (asStr(obj?.["message"]) ??
        asStr(asRecord(obj?.["data"])?.["message"]) ??
        asStr(value) ??
        "The agent stopped unexpectedly. Your work is safe. Retry to continue.");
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

type ActivityNavigation = NonNullable<NonNullable<AgentMessage["activity"]>["navigation"]>;
type ActivityStatus = NonNullable<AgentMessage["activity"]>["status"];

type RawOpenCodeMessage = {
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

type CanonicalTool = {
  id?: string;
  name: string;
  status: string;
  hasState: boolean;
  input?: unknown;
  filePath?: string;
  contentText: string;
  output?: string;
  diff?: string;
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
const isTodoTool = (n: string) =>
  /(?:^|_)(?:todowrite|todo_write|update_plan)$/.test(n.toLowerCase());

function extractTool(part: Record<string, unknown>): CanonicalTool | null {
  const name = asStr(part["name"]) ?? asStr(part["tool"]);
  if (!name) return null;
  const st = asRecord(part["state"]);
  const metadata = asRecord(st?.["metadata"]);
  const created = asRecord(part["time"])?.["created"];
  const filePath = objStr(st?.["input"], "filePath") ?? objStr(st?.["input"], "path");
  const contentText = Array.isArray(st?.["content"])
    ? st["content"]
        .filter((i): i is { type: "text"; text: string } => {
          const r = asRecord(i);
          return (
            r?.["type"] === "text" && typeof r["text"] === "string" && Boolean(r["text"].trim())
          );
        })
        .map((i) => i.text.trim())
        .join("\n")
    : "";
  const id = asStr(part["id"]);
  const output = asStr(st?.["output"]);
  const diff = asStr(metadata?.["diff"]);
  return {
    ...(id && { id }),
    name,
    status: asStr(st?.["status"]) ?? "completed",
    hasState: Boolean(st),
    ...(st?.["input"] !== undefined && { input: st["input"] }),
    ...(filePath && { filePath }),
    contentText,
    ...(output && { output }),
    ...(diff && { diff }),
    ...(metadata && { metadata }),
    ...(st?.["error"] !== undefined && { error: st["error"] }),
    ...(typeof created === "number" && { createdAt: created }),
  };
}

function usageTotal(raw: unknown): number {
  const u = asRecord(raw);
  if (!u) return 0;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
  const cache = asRecord(u["cache"]);
  return (
    (n("input") || n("inputTokens")) +
    (n("output") || n("outputTokens")) +
    (typeof cache?.["read"] === "number" ? (cache["read"] as number) : n("cachedInputTokens"))
  );
}

function extractCanonical(item: RawOpenCodeMessage) {
  const rawRole = item.type ?? item.role;
  if (rawRole !== "user" && rawRole !== "assistant") return null;
  const role: "user" | "assistant" = rawRole;
  const textParts = role === "user" && item.text?.trim() ? [item.text] : [];
  const reasoningParts: string[] = [];
  const tools: CanonicalTool[] = [];
  const blocks: Array<{ type: "text"; text: string } | { type: "tool"; tool: CanonicalTool }> = [];
  const parts = item.content ?? item.parts ?? [];
  for (const part of parts) {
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
  const rec = item as Record<string, unknown>;
  const tokens =
    usageTotal(rec["tokens"]) ||
    usageTotal(rec["usage"]) ||
    parts.reduce(
      (acc, p) =>
        p["type"] === "step-finish"
          ? usageTotal(p["tokens"]) || usageTotal(p["usage"]) || acc
          : acc,
      0,
    );
  return {
    role,
    textParts,
    reasoningParts,
    tools,
    blocks,
    errorText: item.error?.data?.message ?? item.error?.message ?? "",
    tokens,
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

export const navigationMessages = (messages: AgentMessage[], allowed: boolean): AgentMessage[] =>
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
      const ex = raw ? extractCanonical(raw) : null;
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
  const path = objStr(input, "path") ?? objStr(input, "file") ?? objStr(input, "filePath");
  const cmd = objStr(input, "command");
  const q = objStr(input, "query") ?? objStr(input, "pattern");
  if (["write", "edit", "apply_patch"].includes(name) && path) return `Updated ${path}`;
  if (name === "read" && path) return `Read ${path}`;
  if (["bash", "shell"].includes(name) && cmd) return cmd;
  if (["grep", "glob", "search"].includes(name) && q) return `Searched for ${q}`;
  return name.replaceAll("_", " ");
}

const makeToolActivity = (
  id: string,
  name: string,
  status: ActivityStatus,
  summary: string,
  at: number,
  detail?: { text: string; truncated: boolean } | null,
  navigation?: ActivityNavigation,
): AgentMessage => ({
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

function toTimelineTool(
  messageID: string,
  tool: CanonicalTool,
  ordinal: number,
  checkoutDirectory?: string,
): AgentMessage[] {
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
  const errText =
    !tool.contentText && status === "error" && tool.error
      ? readableError(tool.error, browserAction ? "browser" : "tool")
      : "";
  const detail = tool.contentText
    ? { text: bounded(tool.contentText, 4_000), truncated: tool.contentText.length > 4_000 }
    : errText
      ? { text: bounded(errText, 1_000), truncated: errText.length > 1_000 }
      : null;
  return [
    makeToolActivity(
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

function toGroupedTool(tool: CanonicalTool): PersonalCodingTool {
  const out = capTrimmed(tool.contentText || tool.output);
  const diff = capTrimmed(tool.diff);
  const errStr = capTrimmed(asStr(tool.error) ?? asStr(asRecord(tool.error)?.["message"]), 1_000);
  return {
    name: tool.name,
    status: tool.status,
    ...(tool.filePath ? { title: tool.filePath, filePath: tool.filePath } : {}),
    ...(out ? { output: out } : {}),
    ...(diff ? { diff } : {}),
    ...(errStr ? { error: errStr } : {}),
  };
}

function projectTimelineItem(
  item: RawOpenCodeMessage,
  admittedInputs?: ReadonlyMap<string, string | null>,
  checkoutDirectory?: string,
): AgentMessage[] {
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
      makeToolActivity(
        item.id,
        "shell",
        status,
        item.command,
        created,
        detail ? { text: bounded(detail, 4_000), truncated: detail.length > 4_000 } : null,
      ),
    ];
  }
  const ex = extractCanonical(item);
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
  return ex.blocks.flatMap<AgentMessage>((b) =>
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
      : toTimelineTool(item.id, b.tool, toolOrd++, checkoutDirectory),
  );
}

function projectGroupedItem(
  item: RawOpenCodeMessage,
  stripUserPrefix?: (raw: string) => string,
): { msg: PersonalCodingMessage; tokens: number } | null {
  const ex = extractCanonical(item);
  if (!ex) return null;
  const tools = ex.tools.map(toGroupedTool);
  const raw = ex.textParts.join("\n").trim();
  const reasoning = capTrimmed(ex.reasoningParts.join("\n\n"), 8_000);
  const text =
    ex.role === "user"
      ? stripUserPrefix
        ? stripUserPrefix(raw)
        : raw
      : raw || (ex.errorText ? `Error: ${ex.errorText}` : "");
  if (!text && !tools.length && !reasoning) return null;
  return {
    msg: {
      id: item.id,
      role: ex.role,
      text,
      ...(reasoning ? { reasoning } : {}),
      tools,
      createdAt: item.time?.created ?? Date.now(),
    },
    tokens: ex.tokens,
  };
}

export function projectOpenCodeSession(
  page: unknown,
  options: {
    format: "timeline";
    limit?: number;
    admittedInputs?: ReadonlyMap<string, string | null> | undefined;
    checkoutDirectory?: string | undefined;
  },
): { messages: AgentMessage[]; contextTokens: number | null };
export function projectOpenCodeSession(
  page: unknown,
  options: {
    format: "grouped";
    limit?: number;
    stripUserPrefix?: ((raw: string) => string) | undefined;
  },
): { messages: PersonalCodingMessage[]; contextTokens: number | null };
export function projectOpenCodeSession(
  page: unknown,
  options:
    | {
        format: "timeline";
        limit?: number;
        admittedInputs?: ReadonlyMap<string, string | null> | undefined;
        checkoutDirectory?: string | undefined;
      }
    | {
        format: "grouped";
        limit?: number;
        stripUserPrefix?: ((raw: string) => string) | undefined;
      },
): { messages: AgentMessage[] | PersonalCodingMessage[]; contextTokens: number | null } {
  const raw = readOpenCodePageMessages(page).filter((v): v is RawOpenCodeMessage =>
    Boolean(v && typeof v === "object"),
  );
  if (options.format === "timeline") {
    const items = raw.slice(0, options.limit ?? 100).reverse();
    const tokens = items.map((m) => extractCanonical(m)?.tokens ?? 0);
    return {
      messages: items.flatMap((m) =>
        projectTimelineItem(m, options.admittedInputs, options.checkoutDirectory),
      ),
      contextTokens: tokens.findLast((t) => t > 0) ?? null,
    };
  }
  const parsed = raw
    .map((m) => projectGroupedItem(m, options.stripUserPrefix))
    .filter((m): m is { msg: PersonalCodingMessage; tokens: number } => Boolean(m))
    .sort((a, b) => (a.msg.createdAt ?? 0) - (b.msg.createdAt ?? 0));
  return {
    messages: parsed.map((p) => p.msg).slice(-(options.limit ?? 50)),
    contextTokens: parsed.findLast((p) => p.tokens > 0)?.tokens ?? null,
  };
}
