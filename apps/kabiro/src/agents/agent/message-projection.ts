import type {
  SessionMessageAssistantTool,
  SessionMessageInfo,
  SessionMessageShell,
  SessionMessagesResponse,
  SessionMessageUser,
} from "@opencode/client";
import { asRecord } from "#domain/schema-primitives";
import {
  plainErrorMessage,
  plainFailureMessage,
  unreachableMessage,
} from "../../shared/command-error";
import type { AgentMessage, AgentTodoItem } from "./contracts";
import { firstChangedLine } from "./follow-agent";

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
  const line = firstChangedLine(diff);
  return {
    path,
    ...(diff && { hasDiff: true, ...(line && { line }) }),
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

export function extractOpenCodeTodos(page: Pick<SessionMessagesResponse, "data">): AgentTodoItem[] {
  const assistantTools = page.data
    .flatMap((entry, index) => {
      return entry.type === "assistant"
        ? [{ created: entry.time.created, index, tools: entry.content }]
        : [];
    })
    .sort((a, b) => a.created - b.created || a.index - b.index)
    .flatMap((m) => m.tools);
  let latest: AgentTodoItem[] = [];
  for (const t of assistantTools) {
    if (t.type !== "tool" || !isTodoTool(t.name) || t.state.status !== "completed") continue;
    const inp = t.state.input;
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
  tool: SessionMessageAssistantTool,
  checkoutDirectory?: string,
): AgentMessage[] {
  const state = tool.state;
  const status = state.status;
  const browserAction = tool.name.startsWith("kabiro_browser_browser_")
    ? tool.name.slice(23)
    : undefined;
  const input = state.status === "streaming" ? null : state.input;
  const contentText =
    "content" in state
      ? (state.content ?? [])
          .flatMap((p) => (p.type === "text" && p.text.trim() ? [p.text.trim()] : []))
          .join("\n")
      : "";
  const errText =
    !contentText && state.status === "error"
      ? readableError(state.error, browserAction ? "browser" : "tool")
      : "";
  const detail = contentText
    ? { text: bounded(contentText, 4_000), truncated: contentText.length > 4_000 }
    : errText
      ? { text: bounded(errText, 1_000), truncated: errText.length > 1_000 }
      : null;
  return [
    makeToolActivity(
      `${messageID}:tool:${tool.id}`,
      browserAction ? "browser" : tool.name,
      status,
      toolSummary(browserAction ?? tool.name, input),
      tool.time.created,
      detail,
      state.status === "completed"
        ? activityNavigation(tool.name, input, state.metadata, checkoutDirectory)
        : undefined,
    ),
  ];
}

type ProjectTimelineOptions = {
  admittedInputs?: ReadonlyMap<string, string | null> | undefined;
  checkoutDirectory?: string | undefined;
  includeReasoning?: boolean | undefined;
  stripUserPrefix?: ((raw: string) => string) | undefined;
};

function projectShellItem(item: SessionMessageShell, created: number): AgentMessage[] {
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

function projectUserItem(
  item: SessionMessageUser,
  created: number,
  options: ProjectTimelineOptions,
): AgentMessage[] {
  const raw = item.text;
  const admitted = options.admittedInputs?.has(item.id)
    ? options.admittedInputs.get(item.id)
    : asStr(item.metadata?.["kabiroUserText"]);
  if (admitted === null || (admitted === undefined && item.metadata?.["kabiroBootstrap"] === true))
    return [];
  const text = admitted ?? (options.stripUserPrefix ? options.stripUserPrefix(raw) : raw);
  return text.trim()
    ? [{ id: item.id, role: "user", text: bounded(text, 8_000), at: created }]
    : [];
}

function projectTimelineItem(
  item: SessionMessageInfo,
  options: ProjectTimelineOptions,
): AgentMessage[] {
  if (item.type === "idle" && item.outcome === "failed")
    return [
      {
        id: item.id,
        role: "assistant",
        text: readableError(item.error) ?? "Coding agent execution failed.",
        at: item.time.created,
        activity: { name: "Coding agent", status: "error" },
      },
    ];
  const created = item.time.created;
  if (item.type === "shell") return projectShellItem(item, created);
  if (item.type === "user") return projectUserItem(item, created, options);
  if (item.type !== "assistant") return [];
  const out: AgentMessage[] = [];
  const reasoning = options.includeReasoning
    ? capTrimmed(
        item.content.flatMap((p) => (p.type === "reasoning" ? [p.text] : [])).join("\n\n"),
        8_000,
      )
    : undefined;
  if (reasoning)
    out.push({ id: `${item.id}:reasoning`, role: "reasoning", text: reasoning, at: created });
  let textOrd = 0;
  for (const b of item.content) {
    if (b.type === "tool") {
      out.push(...toTimelineTool(item.id, b, options.checkoutDirectory));
    } else if (b.type === "text" && b.text.trim()) {
      out.push({
        id: `${item.id}:text:${textOrd++}`,
        role: "assistant",
        text: bounded(b.text, 8_000),
        at: created,
        ...(b.text.length > 8_000 && { truncated: true }),
      });
    }
  }
  if (!textOrd && item.error)
    out.push({
      id: `${item.id}:error`,
      role: "assistant",
      text: `Error: ${readableError(item.error)}`,
      at: created,
    });
  return out;
}

export function projectOpenCodeSession(
  page: Pick<SessionMessagesResponse, "data">,
  options: {
    format?: "timeline";
    limit?: number;
    admittedInputs?: ReadonlyMap<string, string | null> | undefined;
    checkoutDirectory?: string | undefined;
    includeReasoning?: boolean | undefined;
    stripUserPrefix?: ((raw: string) => string) | undefined;
  } = {},
): { messages: AgentMessage[]; contextTokens: number | null } {
  const items = page.data.slice(0, options.limit ?? page.data.length).reverse();
  const tokens = items.map((m) =>
    m.type === "assistant" && m.tokens ? m.tokens.input + m.tokens.output + m.tokens.cache.read : 0,
  );
  return {
    messages: items.flatMap((m) => projectTimelineItem(m, options)),
    contextTokens: tokens.findLast((t) => t > 0) ?? null,
  };
}
