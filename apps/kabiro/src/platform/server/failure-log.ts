import { redactSecrets } from "#domain/schema-primitives";

const reservedKeys = new Set(["timestamp", "level", "event", "cause"]);
const sensitiveKeyPattern =
  /^(?:authorization|cookie|set[-_]?cookie|x[-_]?api[-_]?key|api[-_]?key|password|secret|token|signature|kabiro[-_]?grant)$/i;

type StringField =
  | "requestId"
  | "attemptId"
  | "changeId"
  | "workspaceId"
  | "projectId"
  | "userId"
  | "component"
  | "releaseId"
  | "sessionId"
  | "turnId"
  | "actorId"
  | "method"
  | "path";

export type LogContext = Partial<Record<StringField, string | null | undefined>> & {
  status?: number | null | undefined;
  durationMs?: number | null | undefined;
  [key: string]: unknown;
};

const bound = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
const safeStringify = (value: unknown) => {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};
const sanitizeText = (text: string, max = 256) =>
  bound(redactSecrets(text).replace(/[\r\n]+/g, " "), max);

function describeFailure(cause: unknown, depth = 0): string {
  if (depth > 3) return "…";
  let text: string;
  if (cause instanceof Error) {
    const frames = (cause.stack ?? "")
      .split("\n")
      .filter((l) => l.trimStart().startsWith("at "))
      .slice(0, 4)
      .join("\n");
    if (/^Failed query:/i.test(cause.message)) {
      const rawCode = (cause.cause as { code?: unknown } | undefined)?.code;
      const code =
        typeof rawCode === "string" && /^[A-Z0-9]{5}$/.test(rawCode) ? ` SQLSTATE ${rawCode}` : "";
      text = `Database query failed${code}${frames ? `\n${frames}` : ""}`;
    } else {
      text = `${cause.name}: ${cause.message}${frames ? `\n${frames}` : ""}`;
      if (cause.cause !== undefined)
        text += `\ncaused by ${describeFailure(cause.cause, depth + 1)}`;
    }
  } else {
    text = typeof cause === "string" ? cause : safeStringify(cause);
  }
  return bound(redactSecrets(text), 2000);
}

function sanitizeFields(fields?: LogContext): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!fields) return out;
  let count = 0;
  for (const [rawKey, value] of Object.entries(fields)) {
    if (count >= 24) break;
    if (value === undefined || value === null) continue;
    const key = bound(rawKey.trim().replace(/[\r\n]+/g, " "), 64);
    if (!key || reservedKeys.has(key)) continue;
    if (sensitiveKeyPattern.test(key)) out[key] = "[redacted]";
    else if (typeof value === "string") out[key] = sanitizeText(value);
    else if (typeof value === "number") {
      if (!Number.isFinite(value)) continue;
      out[key] = value;
    } else if (typeof value === "boolean") out[key] = value;
    else if (value instanceof Error)
      out[key] = bound(describeFailure(value).replace(/[\r\n]+/g, " "), 256);
    else out[key] = sanitizeText(safeStringify(value));
    count++;
  }
  return out;
}

export function logFailure(context: string, cause: unknown, meta?: LogContext) {
  const event = sanitizeText(context);
  const sanitized = sanitizeFields(meta);
  const causeText = cause !== undefined ? describeFailure(cause) : undefined;
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  if (env?.["KABIRO_LOG_FORMAT"]?.trim().toLowerCase() === "json") {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "error",
        event,
        ...sanitized,
        ...(causeText !== undefined ? { cause: causeText } : {}),
      }),
    );
    return;
  }
  const pairs = Object.entries(sanitized).map(
    ([k, v]) =>
      `${k}=${typeof v === "string" && (!v.length || /[\s="]/.test(v)) ? JSON.stringify(v) : String(v)}`,
  );
  const header = pairs.length ? `[kabiro] ${event} ${pairs.join(" ")}` : `[kabiro] ${event}`;
  console.error(causeText !== undefined ? `${header}: ${causeText}` : header);
}

export const reportFailure = (context: string, meta?: LogContext) => (cause: unknown) =>
  logFailure(context, cause, meta);
