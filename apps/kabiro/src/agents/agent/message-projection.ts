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

type ProjectToolState = {
  status: string;
  input?: unknown;
  content?: ReadonlyArray<{ type: string; text?: string }>;
  metadata?: Record<string, unknown>;
  error?: unknown;
};
type ProjectMessageContent = {
  id?: string;
  type: string;
  text?: string;
  name?: string;
  state?: ProjectToolState;
  time?: { created: number; completed?: number; ran?: number };
};
type ProjectMessage = Omit<RawOpenCodeMessage, "content"> & {
  type: string;
  time: { created: number; completed?: number; ran?: number };
  content?: ReadonlyArray<ProjectMessageContent>;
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

type ExtractedOpenCodeToolPart = {
  id?: string | undefined;
  name: string;
  status: string;
  input?: unknown;
  filePath?: string | undefined;
};

type ExtractedOpenCodeMessageContent = {
  role: "user" | "assistant";
  textParts: string[];
  reasoningParts: string[];
  tools: ExtractedOpenCodeToolPart[];
  errorText: string;
};

export const OPENCODE_TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.idle",
  "session.failed",
  "session.error",
  "session.aborted",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

export const OPENCODE_FORM_EVENT_TYPES: ReadonlySet<string> = new Set([
  "form.created",
  "form.replied",
  "form.cancelled",
]);

export const OPENCODE_PROGRESS_EVENT_TYPES: ReadonlySet<string> = new Set([
  "message.part.updated",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.delta",
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.tool.called",
  "session.tool.progress",
  "session.tool.completed",
  "session.tool.success",
  "session.tool.failed",
]);

const asRecord = (v: unknown) =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
const asString = (v: unknown) => (typeof v === "string" ? v : undefined);

export function openCodeEventMatchesSession(event: unknown, opencodeSessionID: string): boolean {
  const data = asRecord(asRecord(event)?.["data"]);
  if (!data) return true;
  for (const candidate of [data, asRecord(data["form"]), asRecord(data["part"])]) {
    const id = asString(candidate?.["sessionID"]);
    if (id !== undefined) return id === opencodeSessionID;
  }
  return true;
}

export function extractOpenCodeToolPart(part: unknown): ExtractedOpenCodeToolPart | null {
  const record = asRecord(part);
  if (record?.["type"] !== "tool") return null;
  const name = asString(record["name"]) ?? asString(record["tool"]);
  if (!name) return null;
  const stateObj = asRecord(record["state"]);
  const input = stateObj?.["input"];
  const inputObj = asRecord(input);
  const filePath = asString(inputObj?.["filePath"]) ?? asString(inputObj?.["path"]);
  const id = asString(record["id"]);
  return {
    ...(id ? { id } : {}),
    name,
    status: asString(stateObj?.["status"]) ?? "completed",
    ...(input !== undefined ? { input } : {}),
    ...(filePath ? { filePath } : {}),
  };
}

export function extractOpenCodeMessageContent(
  item: RawOpenCodeMessage,
): ExtractedOpenCodeMessageContent | null {
  const role = item.type ?? item.role;
  if (role !== "user" && role !== "assistant") return null;
  const textParts: string[] =
    role === "user" && typeof item.text === "string" && item.text.trim() ? [item.text] : [];
  const reasoningParts: string[] = [];
  const tools: ExtractedOpenCodeToolPart[] = [];
  for (const part of item.content ?? item.parts ?? []) {
    const type = part["type"];
    if (type === "text" && typeof part["text"] === "string") {
      textParts.push(part["text"]);
    } else if (type === "reasoning" && typeof part["text"] === "string") {
      reasoningParts.push(part["text"]);
    } else if (type === "tool") {
      const tool = extractOpenCodeToolPart(part);
      if (tool) tools.push(tool);
    }
  }
  return {
    role,
    textParts,
    reasoningParts,
    tools,
    errorText: item.error?.data?.message ?? item.error?.message ?? "",
  };
}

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

const isTodoToolName = (name: string) => {
  const n = name.trim().toLowerCase();
  return TODO_TOOL_NAMES.has(n) || /(?:_todowrite|_todo_write|_update_plan)$/.test(n);
};

function objectString(value: unknown, key: string): string | null {
  if (!value || typeof value !== "object") return null;
  const v = (value as Record<string, unknown>)[key];
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export function activityNavigation(
  name: string,
  input: unknown,
  metadata: unknown,
  checkoutDirectory?: string,
): ActivityNavigation | undefined {
  if (
    !["read", "write", "edit", "apply_patch"].includes(name) ||
    !input ||
    typeof input !== "object"
  ) {
    return;
  }
  const fields = input as { path?: unknown; file?: unknown; filePath?: unknown };
  const supplied = fields.path ?? fields.file ?? fields.filePath;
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
  ) {
    return;
  }
  const diff =
    metadata &&
    typeof metadata === "object" &&
    "diff" in metadata &&
    typeof metadata.diff === "string"
      ? metadata.diff
      : undefined;
  return {
    path,
    ...(diff
      ? { diff: diff.slice(0, 64_000), ...(diff.length > 64_000 ? { truncated: true } : {}) }
      : {}),
  };
}

export function navigationMessages(messages: AgentProjectedMessage[], allowed: boolean) {
  return allowed
    ? messages
    : messages.map((m) => {
        if (!m.activity?.navigation) return m;
        const { navigation: _, ...activity } = m.activity;
        return { ...m, activity };
      });
}

export function readOpenCodePageMessages(page: unknown): unknown[] {
  if (Array.isArray(page)) return page;
  return page && typeof page === "object" && "data" in page && Array.isArray(page.data)
    ? page.data
    : [];
}

function parseTodoList(rawList: readonly unknown[]): AgentTodoItem[] {
  const items: AgentTodoItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawList.length && items.length < 30; i++) {
    const entry = rawList[i];
    if (!entry || typeof entry !== "object") continue;
    const rawContent =
      objectString(entry, "content") ??
      objectString(entry, "text") ??
      objectString(entry, "step") ??
      objectString(entry, "title");
    if (!rawContent) continue;
    const rawId =
      objectString(entry, "id") ??
      (typeof (entry as { id?: unknown }).id === "number"
        ? String((entry as { id: number }).id)
        : null);
    const baseId = rawId ? bounded(rawId, 120) : `todo-${i + 1}`;
    const id = seen.has(baseId) ? bounded(`${baseId}-${i + 1}`, 120) : baseId;
    seen.add(id);
    const rawStatus = (entry as { status?: unknown }).status;
    items.push({
      id,
      content: bounded(rawContent, 400),
      status:
        typeof rawStatus === "string"
          ? (TODO_STATUS_MAP[rawStatus.trim().toLowerCase()] ?? "pending")
          : "pending",
    });
  }
  return items;
}

function extractTodosFromToolPart(part: unknown): AgentTodoItem[] | null {
  const tool = extractOpenCodeToolPart(part);
  if (!tool || !isTodoToolName(tool.name)) return null;
  if (tool.status === "streaming" || tool.status === "error") return null;
  const input = tool.input;
  if (!input || typeof input !== "object") return null;
  const rawList =
    "todos" in input && Array.isArray(input.todos)
      ? input.todos
      : "plan" in input && Array.isArray(input.plan)
        ? input.plan
        : null;
  if (!rawList) return null;
  if (rawList.length === 0) return [];
  const parsed = parseTodoList(rawList);
  return parsed.length > 0 ? parsed : null;
}

export function extractOpenCodeTodos(page: unknown): AgentTodoItem[] {
  const candidates = readOpenCodePageMessages(page)
    .map((entry, index) => ({ entry, index }))
    .filter(
      (
        x,
      ): x is {
        entry: { type: "assistant"; content: readonly unknown[]; time?: { created?: unknown } };
        index: number;
      } =>
        Boolean(
          x.entry &&
            typeof x.entry === "object" &&
            (x.entry as { type?: unknown }).type === "assistant" &&
            Array.isArray((x.entry as { content?: unknown }).content),
        ),
    )
    .sort((a, b) => {
      const ta = typeof a.entry.time?.created === "number" ? a.entry.time.created : 0;
      const tb = typeof b.entry.time?.created === "number" ? b.entry.time.created : 0;
      return ta - tb || a.index - b.index;
    });
  let latest: AgentTodoItem[] = [];
  for (const { entry } of candidates) {
    for (const part of entry.content) {
      const parsed = extractTodosFromToolPart(part);
      if (parsed !== null) latest = parsed;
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

function toolDetail(state: ProjectToolState, context: "tool" | "browser") {
  const output = state.content
    ?.filter((item) => item.type === "text" && item.text?.trim())
    .map((item) => item.text?.trim())
    .join("\n");
  if (output) return { text: bounded(output, 4_000), truncated: output.length > 4_000 };
  if (state.status === "error" && state.error) {
    const error = readableError(state.error, context);
    return { text: bounded(error, 1_000), truncated: error.length > 1_000 };
  }
  return null;
}

function isProjectMessage(v: unknown): v is ProjectMessage {
  return Boolean(
    v &&
      typeof v === "object" &&
      "id" in v &&
      typeof v.id === "string" &&
      "type" in v &&
      typeof v.type === "string" &&
      "time" in v &&
      v.time &&
      typeof v.time === "object" &&
      "created" in v.time &&
      typeof v.time.created === "number" &&
      (!("content" in v) || v.content === undefined || Array.isArray(v.content)),
  );
}

function projectAssistantToolPart(
  messageID: string,
  content: ProjectMessageContent,
  ordinal: number,
  checkoutDirectory?: string,
): AgentProjectedMessage[] {
  if (
    !content.name ||
    !content.state ||
    !content.time ||
    !ACTIVITY_STATUSES.has(content.state.status)
  ) {
    return [];
  }
  const status = content.state.status as ActivityStatus;
  const browserPrefix = "kabiro_browser_browser_";
  const browserAction = content.name.startsWith(browserPrefix)
    ? content.name.slice(browserPrefix.length)
    : undefined;
  const input = status === "streaming" ? null : content.state.input;
  const detail = toolDetail(content.state, browserAction ? "browser" : "tool");
  const summary = toolSummary(browserAction ?? content.name, input);
  const navigation =
    status === "completed"
      ? activityNavigation(content.name, input, content.state.metadata, checkoutDirectory)
      : undefined;
  return [
    {
      id: `${messageID}:tool:${content.id ?? ordinal}`,
      role: "tool",
      text: bounded(summary, 500),
      at: content.time.created,
      activity: {
        name: browserAction ? "browser" : content.name,
        status,
        ...(detail ? { detail: detail.text } : {}),
        ...(summary.length > 500 || detail?.truncated ? { truncated: true } : {}),
        ...(navigation ? { navigation } : {}),
      },
    },
  ];
}

function isBootstrapUserMessage(message: ProjectMessage): boolean {
  return (
    message.metadata?.["kabiroBootstrap"] === true ||
    Boolean(
      message.text?.startsWith("Implement the approved ticket: ") &&
        message.text.includes("\nApproved specification:\n") &&
        message.text.endsWith(
          "Do not commit or push; Kabiro does that after you finish successfully.",
        ),
    )
  );
}

function projectSingleMessage(
  message: ProjectMessage,
  admittedInputs?: ReadonlyMap<string, string | null>,
  checkoutDirectory?: string,
): AgentProjectedMessage[] {
  if (message.type === "user") {
    if (typeof message.text !== "string") return [];
    const admitted = admittedInputs?.get(message.id);
    if (admitted === null || (admitted === undefined && isBootstrapUserMessage(message))) return [];
    return [
      {
        id: message.id,
        role: "user",
        text: bounded(admitted ?? message.text, 8_000),
        at: message.time.created,
      },
    ];
  }
  if (message.type === "assistant") {
    let textOrd = 0;
    let toolOrd = 0;
    return (message.content ?? []).flatMap<AgentProjectedMessage>((c) => {
      if (c.type === "text") {
        const ord = textOrd++;
        if (!c.text?.trim()) return [];
        return [
          {
            id: `${message.id}:text:${ord}`,
            role: "assistant",
            text: bounded(c.text, 8_000),
            at: message.time.created,
            ...(c.text.length > 8_000 ? { truncated: true } : {}),
          },
        ];
      }
      return c.type === "tool"
        ? projectAssistantToolPart(message.id, c, toolOrd++, checkoutDirectory)
        : [];
    });
  }
  if (message.type === "shell" && message.command) {
    const status: ActivityStatus =
      message.status === "running"
        ? "running"
        : message.status === "exited" && message.exit === 0
          ? "completed"
          : "error";
    const detail = message.output?.output?.trim();
    return [
      {
        id: message.id,
        role: "tool",
        text: bounded(message.command, 500),
        at: message.time.created,
        activity: {
          name: "shell",
          status,
          ...(detail ? { detail: bounded(detail, 4_000) } : {}),
          ...(message.command.length > 500 || (detail?.length ?? 0) > 4_000
            ? { truncated: true }
            : {}),
        },
      },
    ];
  }
  return [];
}

export function projectMessages(
  messages: unknown,
  admittedInputs?: ReadonlyMap<string, string | null>,
  checkoutDirectory?: string,
): AgentProjectedMessage[] {
  if (
    !messages ||
    typeof messages !== "object" ||
    !("data" in messages) ||
    !Array.isArray(messages.data)
  ) {
    return [];
  }
  return messages.data
    .filter(isProjectMessage)
    .slice(0, 100)
    .reverse()
    .flatMap((m) => projectSingleMessage(m, admittedInputs, checkoutDirectory));
}
