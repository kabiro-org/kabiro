const MAX_FAILURE_LENGTH = 2000;
const MAX_EVENT_LENGTH = 256;
const MAX_FIELD_LENGTH = 256;
const MAX_KEY_LENGTH = 64;
const MAX_FIELDS = 24;

const secretPatterns: Array<[RegExp, string]> = [
  [/(kabiro-grant|token|secret|password|signature|api[-_]?key)=([^&\s"']+)/gi, "$1=[redacted]"],
  [/(authorization["']?[ \t]*:[ \t]*["']?)(bearer|basic)[ \t]+[^\s"'\r\n}]+/gi, "$1$2 [redacted]"],
  [/\b(bearer)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [redacted]"],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, "$1[redacted]@"],
  [/(\bx[-_]api[-_]key(["'])?[ \t]*:[ \t]*\2)[^\r\n"' ,;}]*(?=\2|$|[\s,;}])/gi, "$1[redacted]"],
  [/(\b(?:set-)?cookie["']?[ \t]*:[ \t]*\[)[^\]\r\n]*(\])/gi, '$1"[redacted]"$2'],
  [/(\b(?:set-)?cookie"?[ \t]*:[ \t]*")[^"\r\n]*(")/gi, "$1[redacted]$2"],
  [/(\b(?:set-)?cookie'?[ \t]*:[ \t]*')[^'\r\n]*(')/gi, "$1[redacted]$2"],
  [/(\b(?:set-)?cookie:[ \t]*)(?!["'[\r\n])[^\r\n]+/gi, "$1[redacted]"],
];

const reservedKeys = new Set(["timestamp", "level", "event", "cause"]);
const sensitiveKeyPattern =
  /^(?:authorization|cookie|set[-_]?cookie|x[-_]?api[-_]?key|api[-_]?key|password|secret|token|signature|kabiro[-_]?grant)$/i;

export type LogContext = {
  requestId?: string | null | undefined;
  attemptId?: string | null | undefined;
  changeId?: string | null | undefined;
  workspaceId?: string | null | undefined;
  projectId?: string | null | undefined;
  userId?: string | null | undefined;
  component?: string | null | undefined;
  releaseId?: string | null | undefined;
  sessionId?: string | null | undefined;
  turnId?: string | null | undefined;
  actorId?: string | null | undefined;
  method?: string | null | undefined;
  path?: string | null | undefined;
  status?: number | null | undefined;
  durationMs?: number | null | undefined;
  [key: string]: unknown;
};

type SanitizedValue = string | number | boolean;

const boundText = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}…` : text;
const safeStringify = (value: unknown) => {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};
const redactSecrets = (text: string) =>
  secretPatterns.reduce((acc, [pattern, repl]) => acc.replace(pattern, repl), text);
const sanitizeText = (text: string, max = MAX_FIELD_LENGTH) =>
  boundText(redactSecrets(text).replace(/[\r\n]+/g, " "), max);

function describeFailure(cause: unknown, depth = 0): string {
  if (depth > 3) return "…";
  let text: string;
  if (cause instanceof Error) {
    const frames = (cause.stack ?? "")
      .split("\n")
      .filter((line) => line.trimStart().startsWith("at "))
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
  return boundText(redactSecrets(text), MAX_FAILURE_LENGTH);
}

function sanitizeFields(fields?: LogContext): Record<string, SanitizedValue> {
  const sanitized: Record<string, SanitizedValue> = {};
  if (!fields) return sanitized;
  let count = 0;
  for (const [rawKey, value] of Object.entries(fields)) {
    if (count >= MAX_FIELDS) break;
    if (value === undefined || value === null) continue;
    const key = boundText(rawKey.trim().replace(/[\r\n]+/g, " "), MAX_KEY_LENGTH);
    if (!key || reservedKeys.has(key)) continue;
    if (sensitiveKeyPattern.test(key)) sanitized[key] = "[redacted]";
    else if (typeof value === "string") sanitized[key] = sanitizeText(value);
    else if (typeof value === "number") {
      if (!Number.isFinite(value)) continue;
      sanitized[key] = value;
    } else if (typeof value === "boolean") sanitized[key] = value;
    else if (value instanceof Error)
      sanitized[key] = boundText(describeFailure(value).replace(/[\r\n]+/g, " "), MAX_FIELD_LENGTH);
    else sanitized[key] = sanitizeText(safeStringify(value));
    count++;
  }
  return sanitized;
}

export function logFailure(context: string, cause: unknown, meta?: LogContext) {
  const safeEvent = sanitizeText(context, MAX_EVENT_LENGTH);
  const sanitized = sanitizeFields(meta);
  const causeText = cause !== undefined ? describeFailure(cause) : undefined;
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  if (env?.["KABIRO_LOG_FORMAT"]?.trim().toLowerCase() === "json") {
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "error",
        event: safeEvent,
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
  const header = pairs.length
    ? `[kabiro] ${safeEvent} ${pairs.join(" ")}`
    : `[kabiro] ${safeEvent}`;
  console.error(causeText !== undefined ? `${header}: ${causeText}` : header);
}

/** Replacement for `.catch(() => {})` on work that must not throw but must stay visible. */
export function reportFailure(context: string, meta?: LogContext) {
  return (cause: unknown) => logFailure(context, cause, meta);
}
