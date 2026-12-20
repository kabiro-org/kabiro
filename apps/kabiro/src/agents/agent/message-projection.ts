import { asRecord } from "../models/inference-contracts";
import type { AgentTodoItem } from "./contracts";
import { bounded, readableError } from "./controller-types";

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
  metadata?: Record<string, unknown>;
  error?: unknown;
  createdAt?: number;
};

const ACTIVITY_STATUSES = new Set(["pending", "streaming", "running", "completed", "error"]);
const TODO_NAMES = new Set(["todowrite", "todo_write", "update_plan"]);
const TODO_STATUS: Record<string, AgentTodoItem["status"]> = {
  done: "completed",
  complete: "completed",
  completed: "completed",
  in_progress: "in_progress",
  "in-progress": "in_progress",
  active: "in_progress",
  running: "in_progress",
  cancelled: "cancelled",
  canceled: "cancelled",
  skipped: "cancelled",
};

const asStr = (v: unknown) => (typeof v === "string" ? v : undefined);
const isTodoTool = (n: string) => {
  const l = n.trim().toLowerCase();
  return TODO_NAMES.has(l) || /(?:_todowrite|_todo_write|_update_plan)$/.test(l);
};
const objStr = (v: unknown, k: string) => {
  const s = asRecord(v)?.[k];
  return typeof s === "string" && s.trim() ? s.trim() : null;
};

function extractTool(part: unknown): ExtractedTool | null {
  const r = asRecord(part);
  if (r?.["type"] !== "tool") return null;
  const name = asStr(r["name"]) ?? asStr(r["tool"]);
  if (!name) return null;
  const st = asRecord(r["state"]);
  const inp = asRecord(st?.["input"]);
  const filePath = asStr(inp?.["filePath"]) ?? asStr(inp?.["path"]);
  const id = asStr(r["id"]);
  const created = asRecord(r["time"])?.["created"];
  const metadata = asRecord(st?.["metadata"]);
  return {
    ...(id ? { id } : {}),
    name,
    status: asStr(st?.["status"]) ?? "completed",
    hasState: Boolean(st),
    ...(st?.["input"] !== undefined ? { input: st["input"] } : {}),
    ...(filePath ? { filePath } : {}),
    ...(Array.isArray(st?.["content"]) ? { content: st["content"] } : {}),
    ...(metadata ? { metadata } : {}),
    ...(st?.["error"] !== undefined ? { error: st["error"] } : {}),
    ...(typeof created === "number" ? { createdAt: created } : {}),
  };
}

export function extractOpenCodeMessageContent(item: RawOpenCodeMessage) {
  const role = item.type ?? item.role;
  if (role !== "user" && role !== "assistant") return null;
  const textParts =
    role === "user" && typeof item.text === "string" && item.text.trim() ? [item.text] : [];
  const reasoningParts: string[] = [];
  const tools: ExtractedTool[] = [];
  const blocks: Array<{ type: "text"; text: string } | { type: "tool"; tool: ExtractedTool }> = [];
  for (const part of item.content ?? item.parts ?? []) {
    if (part["type"] === "text" && typeof part["text"] === "string") {
      textParts.push(part["text"]);
      blocks.push({ type: "text", text: part["text"] });
    } else if (part["type"] === "reasoning" && typeof part["text"] === "string") {
      reasoningParts.push(part["text"]);
    } else if (part["type"] === "tool") {
      const tool = extractTool(part);
      if (tool) {
        tools.push(tool);
        blocks.push({ type: "tool", tool });
      }
    }
  }
  return {
    role,
    textParts,
    reasoningParts,
    tools,
    blocks,
    errorText: item.error?.data?.message ?? item.error?.message ?? "",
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
    [...path].some((c) => c === "\\" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    path
      .split("/")
      .some((p) => !p || p === "." || p === ".." || p === ".git" || p.startsWith(".kabiro-save-"))
  )
    return;
  const diff = asStr(asRecord(metadata)?.["diff"]);
  return {
    path,
    ...(diff
      ? { diff: diff.slice(0, 64_000), ...(diff.length > 64_000 ? { truncated: true } : {}) }
      : {}),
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

function parseTodos(rawList: readonly unknown[]): AgentTodoItem[] {
  const [items, seen]: [AgentTodoItem[], Set<string>] = [[], new Set()];
  for (let i = 0; i < rawList.length && items.length < 30; i++) {
    const e = asRecord(rawList[i]);
    if (!e) continue;
    const text =
      objStr(e, "content") ?? objStr(e, "text") ?? objStr(e, "step") ?? objStr(e, "title");
    if (!text) continue;
    const rawId = objStr(e, "id") ?? (typeof e["id"] === "number" ? String(e["id"]) : null);
    const base = rawId ? bounded(rawId, 120) : `todo-${i + 1}`;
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
  const candidates = readOpenCodePageMessages(page)
    .flatMap((entry, index) => {
      const raw = asRecord(entry) as RawOpenCodeMessage | null;
      const ex = raw ? extractOpenCodeMessageContent(raw) : null;
      return ex?.role === "assistant"
        ? [{ created: raw?.time?.created ?? 0, index, tools: ex.tools }]
        : [];
    })
    .sort((a, b) => a.created - b.created || a.index - b.index);
  let latest: AgentTodoItem[] = [];
  for (const { tools } of candidates) {
    for (const t of tools) {
      if (!isTodoTool(t.name) || t.status === "streaming" || t.status === "error") continue;
      const inp = asRecord(t.input);
      const list = Array.isArray(inp?.["todos"])
        ? inp["todos"]
        : Array.isArray(inp?.["plan"])
          ? inp["plan"]
          : null;
      if (!list) continue;
      latest = list.length ? parseTodos(list) : [];
    }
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

function projectToolPart(
  messageID: string,
  tool: ExtractedTool,
  ordinal: number,
  checkoutDirectory?: string,
): AgentProjectedMessage[] {
  if (!tool.hasState || tool.createdAt === undefined || !ACTIVITY_STATUSES.has(tool.status))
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
    !output && tool.status === "error" && tool.error
      ? readableError(tool.error, browserAction ? "browser" : "tool")
      : "";
  const detail = output
    ? { text: bounded(output, 4_000), truncated: output.length > 4_000 }
    : errText
      ? { text: bounded(errText, 1_000), truncated: errText.length > 1_000 }
      : null;
  const summary = toolSummary(browserAction ?? tool.name, input);
  const nav =
    status === "completed"
      ? activityNavigation(tool.name, input, tool.metadata, checkoutDirectory)
      : undefined;
  return [
    {
      id: `${messageID}:tool:${tool.id ?? ordinal}`,
      role: "tool",
      text: bounded(summary, 500),
      at: tool.createdAt,
      activity: {
        name: browserAction ? "browser" : tool.name,
        status,
        ...(detail ? { detail: detail.text } : {}),
        ...(summary.length > 500 || detail?.truncated ? { truncated: true } : {}),
        ...(nav ? { navigation: nav } : {}),
      },
    },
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
      {
        id: item.id,
        role: "tool",
        text: bounded(item.command, 500),
        at: created,
        activity: {
          name: "shell",
          status,
          ...(detail ? { detail: bounded(detail, 4_000) } : {}),
          ...(item.command.length > 500 || (detail?.length ?? 0) > 4_000
            ? { truncated: true }
            : {}),
        },
      },
    ];
  }
  const ex = extractOpenCodeMessageContent(item);
  if (!ex) return [];
  if (ex.role === "user") {
    if (typeof item.text !== "string") return [];
    const admitted = admittedInputs?.get(item.id);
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
              ...(b.text.length > 8_000 ? { truncated: true } : {}),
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
