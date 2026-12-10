import type { AgentTodoItem } from "./contracts";
import { bounded, readableError } from "./native-errors";

export type ActivityNavigation = { path: string; diff?: string; truncated?: boolean };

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
  )
    return;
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
    [...path].some(
      (character) =>
        character === "\\" || character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    path.includes("://") ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part === ".git" ||
          part.startsWith(".kabiro-save-"),
      )
  )
    return;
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

type ActivityStatus = "pending" | "streaming" | "running" | "completed" | "error";
const ACTIVITY_STATUSES = new Set<string>([
  "pending",
  "streaming",
  "running",
  "completed",
  "error",
]);
const activityStatus = (value: string): ActivityStatus | undefined =>
  ACTIVITY_STATUSES.has(value) ? (value as ActivityStatus) : undefined;

type ProjectToolState = {
  status: string;
  input?: unknown | undefined;
  content?: ReadonlyArray<{ type: string; text?: string | undefined }> | undefined;
  metadata?: Record<string, unknown> | undefined;
  error?: unknown | undefined;
};

type ProjectMessageContent = {
  id?: string | undefined;
  type: string;
  text?: string | undefined;
  name?: string | undefined;
  state?: ProjectToolState | undefined;
  time?: { created: number; completed?: number; ran?: number } | undefined;
};

type ProjectMessage = {
  id: string;
  type: string;
  time: { created: number; completed?: number; ran?: number };
  text?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  content?: ReadonlyArray<ProjectMessageContent> | undefined;
  status?: string | undefined;
  exit?: number | string | undefined;
  output?: { output?: string | undefined } | undefined;
  command?: string | undefined;
};

function isProjectMessage(value: unknown): value is ProjectMessage {
  if (!value || typeof value !== "object") return false;
  if (!("id" in value) || typeof value.id !== "string") return false;
  if (!("type" in value) || typeof value.type !== "string") return false;
  if (!("time" in value) || !value.time || typeof value.time !== "object") return false;
  if (!("created" in value.time) || typeof value.time.created !== "number") return false;
  return !("content" in value) || value.content === undefined || Array.isArray(value.content);
}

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

export function navigationMessages(messages: AgentProjectedMessage[], allowed: boolean) {
  if (allowed) return messages;
  return messages.map((message) => {
    if (!message.activity?.navigation) return message;
    const { navigation: _, ...activity } = message.activity;
    return { ...message, activity };
  });
}

function objectString(value: unknown, key: string) {
  if (!value || typeof value !== "object") return null;
  const candidate = (value as Record<string, unknown>)[key];
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

const TODO_TOOL_NAMES = new Set(["todowrite", "todo_write", "update_plan"]);
const MAX_AGENT_TODOS = 30;
const MAX_AGENT_TODO_CONTENT = 400;
const MAX_AGENT_TODO_ID = 120;

function isTodoToolName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return (
    TODO_TOOL_NAMES.has(normalized) ||
    normalized.endsWith("_todowrite") ||
    normalized.endsWith("_todo_write") ||
    normalized.endsWith("_update_plan")
  );
}

function normalizeTodoStatus(value: unknown): AgentTodoItem["status"] {
  if (typeof value !== "string") return "pending";
  const normalized = value.trim().toLowerCase();
  if (normalized === "done" || normalized === "complete" || normalized === "completed") {
    return "completed";
  }
  if (
    normalized === "in_progress" ||
    normalized === "in-progress" ||
    normalized === "active" ||
    normalized === "running"
  ) {
    return "in_progress";
  }
  if (normalized === "cancelled" || normalized === "canceled" || normalized === "skipped") {
    return "cancelled";
  }
  return "pending";
}

function parseTodoList(rawList: readonly unknown[]): AgentTodoItem[] {
  const items: AgentTodoItem[] = [];
  const seenIDs = new Set<string>();
  for (let index = 0; index < rawList.length && items.length < MAX_AGENT_TODOS; index += 1) {
    const entry = rawList[index];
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
    const baseId = rawId ? bounded(rawId, MAX_AGENT_TODO_ID) : `todo-${index + 1}`;
    const id = seenIDs.has(baseId) ? bounded(`${baseId}-${index + 1}`, MAX_AGENT_TODO_ID) : baseId;
    seenIDs.add(id);
    items.push({
      id,
      content: bounded(rawContent, MAX_AGENT_TODO_CONTENT),
      status: normalizeTodoStatus((entry as { status?: unknown }).status),
    });
  }
  return items;
}

export function readOpenCodePageMessages(page: unknown): unknown[] {
  if (Array.isArray(page)) return page;
  if (page && typeof page === "object" && "data" in page && Array.isArray(page.data)) {
    return page.data;
  }
  return [];
}

type AssistantTodoMessage = {
  type: "assistant";
  content: readonly unknown[];
  time?: { created?: unknown };
};

function isAssistantTodoMessage(entry: unknown): entry is AssistantTodoMessage {
  if (!entry || typeof entry !== "object") return false;
  const record = entry as { type?: unknown; content?: unknown };
  return record.type === "assistant" && Array.isArray(record.content);
}

function messageCreatedAt(entry: AssistantTodoMessage): number {
  return typeof entry.time?.created === "number" ? entry.time.created : 0;
}

function extractTodosFromToolPart(part: unknown): AgentTodoItem[] | null {
  if (!part || typeof part !== "object") return null;
  const tool = part as ProjectMessageContent;
  if (tool.type !== "tool" || typeof tool.name !== "string" || !isTodoToolName(tool.name)) {
    return null;
  }
  if (tool.state?.status === "streaming" || tool.state?.status === "error") return null;
  const input = tool.state?.input;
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
  const candidates: Array<{ entry: AssistantTodoMessage; index: number }> = [];
  for (const [index, entry] of readOpenCodePageMessages(page).entries()) {
    if (isAssistantTodoMessage(entry)) candidates.push({ entry, index });
  }
  candidates.sort(
    (left, right) =>
      messageCreatedAt(left.entry) - messageCreatedAt(right.entry) || left.index - right.index,
  );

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

function isKabiroBootstrapMessage(message: { text: string; metadata?: Record<string, unknown> }) {
  return (
    message.metadata?.["kabiroBootstrap"] === true ||
    (message.text.startsWith("Implement the approved ticket: ") &&
      message.text.includes("\nApproved specification:\n") &&
      message.text.endsWith(
        "Do not commit or push; Kabiro does that after you finish successfully.",
      ))
  );
}

function projectUserMessage(
  message: ProjectMessage,
  admittedInputs?: ReadonlyMap<string, string | null>,
): AgentProjectedMessage[] {
  if (typeof message.text !== "string") return [];
  const admittedText = admittedInputs?.get(message.id);
  if (admittedText === null) return [];
  if (
    admittedText === undefined &&
    isKabiroBootstrapMessage({
      text: message.text,
      ...(message.metadata ? { metadata: message.metadata } : {}),
    })
  ) {
    return [];
  }
  return [
    {
      id: message.id,
      role: "user",
      text: bounded(admittedText ?? message.text, 8_000),
      at: message.time.created,
    },
  ];
}

function projectAssistantToolPart(
  messageID: string,
  content: ProjectMessageContent,
  ordinal: number,
  checkoutDirectory?: string,
): AgentProjectedMessage[] {
  if (!content.name || !content.state || !content.time) return [];
  const status = activityStatus(content.state.status);
  if (!status) return [];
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

function projectAssistantMessage(
  message: ProjectMessage,
  checkoutDirectory?: string,
): AgentProjectedMessage[] {
  let textOrdinal = 0;
  let toolOrdinal = 0;
  return (message.content ?? []).flatMap<AgentProjectedMessage>((content) => {
    if (content.type === "text") {
      const ordinal = textOrdinal++;
      if (!content.text?.trim()) return [];
      const text = content.text;
      return [
        {
          id: `${message.id}:text:${ordinal}`,
          role: "assistant",
          text: bounded(text, 8_000),
          at: message.time.created,
          ...(text.length > 8_000 ? { truncated: true } : {}),
        },
      ];
    }
    if (content.type === "tool") {
      return projectAssistantToolPart(message.id, content, toolOrdinal++, checkoutDirectory);
    }
    return [];
  });
}

function projectShellMessage(message: ProjectMessage): AgentProjectedMessage[] {
  if (!message.command) return [];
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

export function projectMessages(
  messages: unknown,
  admittedInputs?: ReadonlyMap<string, string | null>,
  checkoutDirectory?: string,
) {
  if (!messages || typeof messages !== "object" || !("data" in messages)) return [];
  if (!Array.isArray(messages.data)) return [];
  return messages.data
    .filter(isProjectMessage)
    .slice(0, 100)
    .reverse()
    .flatMap<AgentProjectedMessage>((message) => {
      if (message.type === "user") return projectUserMessage(message, admittedInputs);
      if (message.type === "assistant") return projectAssistantMessage(message, checkoutDirectory);
      if (message.type === "shell") return projectShellMessage(message);
      return [];
    });
}
