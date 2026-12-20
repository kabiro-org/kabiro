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

type ExtractedToolPart = {
  id?: string | undefined;
  name: string;
  status: string;
  hasState: boolean;
  input?: unknown;
  filePath?: string | undefined;
  content?: ReadonlyArray<{ type?: unknown; text?: unknown }> | undefined;
  metadata?: Record<string, unknown> | undefined;
  error?: unknown;
  createdAt?: number | undefined;
};

const ACTIVITY_STATUSES = new Set<string>([
  "pending",
  "streaming",
  "running",
  "completed",
  "error",
]);
const TODO_TOOL_NAMES = new Set(["todowrite", "todo_write", "update_plan"]);
const TODO_STATUS_MAP: Record<string, AgentTodoItem["status"]> = {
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

const asString = (v: unknown) => (typeof v === "string" ? v : undefined);
const isTodoToolName = (name: string) => {
  const n = name.trim().toLowerCase();
  return TODO_TOOL_NAMES.has(n) || /(?:_todowrite|_todo_write|_update_plan)$/.test(n);
};
const objectString = (value: unknown, key: string) => {
  const v = asRecord(value)?.[key];
  return typeof v === "string" && v.trim() ? v.trim() : null;
};

function extractToolPart(part: unknown): ExtractedToolPart | null {
  const record = asRecord(part);
  if (record?.["type"] !== "tool") return null;
  const name = asString(record["name"]) ?? asString(record["tool"]);
  if (!name) return null;
  const stateObj = asRecord(record["state"]);
  const inputObj = asRecord(stateObj?.["input"]);
  const filePath = asString(inputObj?.["filePath"]) ?? asString(inputObj?.["path"]);
  const id = asString(record["id"]);
  const created = asRecord(record["time"])?.["created"];
  const metadata = asRecord(stateObj?.["metadata"]);
  return {
    ...(id ? { id } : {}),
    name,
    status: asString(stateObj?.["status"]) ?? "completed",
    hasState: Boolean(stateObj),
    ...(stateObj?.["input"] !== undefined ? { input: stateObj["input"] } : {}),
    ...(filePath ? { filePath } : {}),
    ...(Array.isArray(stateObj?.["content"]) ? { content: stateObj["content"] } : {}),
    ...(metadata ? { metadata } : {}),
    ...(stateObj?.["error"] !== undefined ? { error: stateObj["error"] } : {}),
    ...(typeof created === "number" ? { createdAt: created } : {}),
  };
}

export function extractOpenCodeMessageContent(item: RawOpenCodeMessage) {
  const role = item.type ?? item.role;
  if (role !== "user" && role !== "assistant") return null;
  const textParts: string[] =
    role === "user" && typeof item.text === "string" && item.text.trim() ? [item.text] : [];
  const reasoningParts: string[] = [];
  const tools: ExtractedToolPart[] = [];
  const blocks: Array<{ type: "text"; text: string } | { type: "tool"; tool: ExtractedToolPart }> =
    [];
  for (const part of item.content ?? item.parts ?? []) {
    const type = part["type"];
    if (type === "text" && typeof part["text"] === "string") {
      textParts.push(part["text"]);
      blocks.push({ type: "text", text: part["text"] });
    } else if (type === "reasoning" && typeof part["text"] === "string") {
      reasoningParts.push(part["text"]);
    } else if (type === "tool") {
      const tool = extractToolPart(part);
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
  const supplied = fields["path"] ?? fields["file"] ?? fields["filePath"];
  if (typeof supplied !== "string") return;
  const path =
    checkoutDirectory && supplied.startsWith(`${checkoutDirectory}/`)
      ? supplied.slice(checkoutDirectory.length + 1)
      : supplied;
  if (
    !path ||
    path.length > 1000 ||
    path.startsWith("/") ||
    [...path].some((ch) => ch === "\\" || ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) ||
    path.includes("://") ||
    path
      .split("/")
      .some((p) => !p || p === "." || p === ".." || p === ".git" || p.startsWith(".kabiro-save-"))
  )
    return;
  const diff = asString(asRecord(metadata)?.["diff"]);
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

function parseTodoList(rawList: readonly unknown[]): AgentTodoItem[] {
  const items: AgentTodoItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawList.length && items.length < 30; i++) {
    const entry = asRecord(rawList[i]);
    if (!entry) continue;
    const rawContent =
      objectString(entry, "content") ??
      objectString(entry, "text") ??
      objectString(entry, "step") ??
      objectString(entry, "title");
    if (!rawContent) continue;
    const rawId =
      objectString(entry, "id") ?? (typeof entry["id"] === "number" ? String(entry["id"]) : null);
    const baseId = rawId ? bounded(rawId, 120) : `todo-${i + 1}`;
    const id = seen.has(baseId) ? bounded(`${baseId}-${i + 1}`, 120) : baseId;
    seen.add(id);
    items.push({
      id,
      content: bounded(rawContent, 400),
      status:
        typeof entry["status"] === "string"
          ? (TODO_STATUS_MAP[entry["status"].trim().toLowerCase()] ?? "pending")
          : "pending",
    });
  }
  return items;
}

export function extractOpenCodeTodos(page: unknown): AgentTodoItem[] {
  const candidates = readOpenCodePageMessages(page)
    .flatMap((entry, index) => {
      const raw = asRecord(entry) as RawOpenCodeMessage | null;
      const extracted = raw ? extractOpenCodeMessageContent(raw) : null;
      return extracted?.role === "assistant"
        ? [{ created: raw?.time?.created ?? 0, index, tools: extracted.tools }]
        : [];
    })
    .sort((a, b) => a.created - b.created || a.index - b.index);
  let latest: AgentTodoItem[] = [];
  for (const { tools } of candidates) {
    for (const tool of tools) {
      if (!isTodoToolName(tool.name) || tool.status === "streaming" || tool.status === "error")
        continue;
      const inp = asRecord(tool.input);
      const rawList = Array.isArray(inp?.["todos"])
        ? inp["todos"]
        : Array.isArray(inp?.["plan"])
          ? inp["plan"]
          : null;
      if (!rawList) continue;
      if (!rawList.length) latest = [];
      else {
        const parsed = parseTodoList(rawList);
        if (parsed.length) latest = parsed;
      }
    }
  }
  return latest;
}

function toolSummary(name: string, input: unknown) {
  if (isTodoToolName(name)) return "Updated plan";
  const path = objectString(input, "path") ?? objectString(input, "file");
  const command = objectString(input, "command");
  const query = objectString(input, "query") ?? objectString(input, "pattern");
  if (["write", "edit", "apply_patch"].includes(name) && path) return `Updated ${path}`;
  if (name === "read" && path) return `Read ${path}`;
  if (["bash", "shell"].includes(name) && command) return command;
  if (["grep", "glob", "search"].includes(name) && query) return `Searched for ${query}`;
  return name.replaceAll("_", " ");
}

function projectAssistantToolPart(
  messageID: string,
  tool: ExtractedToolPart,
  ordinal: number,
  checkoutDirectory?: string,
): AgentProjectedMessage[] {
  if (!tool.hasState || tool.createdAt === undefined || !ACTIVITY_STATUSES.has(tool.status))
    return [];
  const status = tool.status as ActivityStatus;
  const browserAction = tool.name.startsWith("kabiro_browser_browser_")
    ? tool.name.slice("kabiro_browser_browser_".length)
    : undefined;
  const input = status === "streaming" ? null : tool.input;
  const output = tool.content
    ?.filter((item) => item.type === "text" && typeof item.text === "string" && item.text.trim())
    .map((item) => (item.text as string).trim())
    .join("\n");
  const detail = output
    ? { text: bounded(output, 4_000), truncated: output.length > 4_000 }
    : tool.status === "error" && tool.error
      ? (() => {
          const err = readableError(tool.error, browserAction ? "browser" : "tool");
          return { text: bounded(err, 1_000), truncated: err.length > 1_000 };
        })()
      : null;
  const summary = toolSummary(browserAction ?? tool.name, input);
  const navigation =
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
        ...(navigation ? { navigation } : {}),
      },
    },
  ];
}

function projectSingleMessage(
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
  const extracted = extractOpenCodeMessageContent(item);
  if (!extracted) return [];
  if (extracted.role === "user") {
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
  return extracted.blocks.flatMap<AgentProjectedMessage>((block) => {
    if (block.type === "text") {
      const ord = textOrd++;
      return block.text.trim()
        ? [
            {
              id: `${item.id}:text:${ord}`,
              role: "assistant",
              text: bounded(block.text, 8_000),
              at: created,
              ...(block.text.length > 8_000 ? { truncated: true } : {}),
            },
          ]
        : [];
    }
    return projectAssistantToolPart(item.id, block.tool, toolOrd++, checkoutDirectory);
  });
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
    .flatMap((m) => projectSingleMessage(m, admittedInputs, checkoutDirectory));
