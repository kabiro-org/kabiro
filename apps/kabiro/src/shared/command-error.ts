import type { z } from "zod";

export type CommandErrorCode =
  "invalid" | "conflict" | "not-found" | "unavailable" | "forbidden" | "unauthenticated";

export type CommandErrorReason =
  | "rate-limited"
  | "provider-auth"
  | "provider-quota"
  | "context-too-long"
  | "provider-unavailable"
  | "provider-network"
  | "coding-allowance"
  | "stale-request"
  | "work-changed"
  | "namespace-collision"
  | "database-state"
  | "unreachable";

export type CommandErrorOptions = {
  reason?: CommandErrorReason;
  cause?: unknown;
};

export class CommandError extends Error {
  readonly reason?: CommandErrorReason;

  constructor(
    readonly code: CommandErrorCode,
    message: string,
    options?: CommandErrorOptions,
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CommandError";
    if (options?.reason !== undefined) this.reason = options.reason;
  }

  get status() {
    return {
      invalid: 400,
      unauthenticated: 401,
      forbidden: 403,
      "not-found": 404,
      conflict: 409,
      unavailable: 503,
    }[this.code];
  }
}

export function parseBoundedCommand<T>(
  raw: unknown,
  schema: z.ZodType<T>,
  maxBytes: number,
  label: string,
): T {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    throw new CommandError("invalid", `Invalid ${label}`);
  }
  if (new TextEncoder().encode(serialized).byteLength > maxBytes)
    throw new CommandError("conflict", `${label} is too large`);
  return schema.parse(raw);
}

export const unreachableMessage =
  "Kabiro could not reach the server. Check your connection, then try again.";

/** True when a call failed only because the network or server was briefly unreachable. */
export function isUnreachable(cause: unknown) {
  return (
    (cause instanceof CommandError && cause.reason === "unreachable") ||
    (cause instanceof Error && cause.message === unreachableMessage)
  );
}

export const genericFailure = "Kabiro could not complete that action. Try again.";
export const sessionExpiredMessage =
  "Your session expired. Reload to sign in again—your drafts are saved.";
const databaseFailureMessage =
  "Kabiro could not confirm its saved state. Check the current status before starting another action.";

const reasonMessages: Record<CommandErrorReason, string> = {
  "rate-limited":
    "The model provider is limiting requests right now. Wait a minute, then retry. Your work is safe.",
  "provider-auth":
    "The model provider rejected Kabiro's credentials. Ask a System Manager to check the model connection, then retry. Your work is safe.",
  "provider-quota":
    "The model provider reports that the account has no quota left. Ask a System Manager to check the provider account, then retry. Your work is safe.",
  "context-too-long":
    "This conversation is too long for the model. Start a new conversation or shorten the request. Your work is safe.",
  "provider-unavailable":
    "The model provider is temporarily unavailable. Wait a minute, then retry. Your work is safe.",
  "provider-network":
    "Kabiro lost its connection to the model provider. Wait a minute, then retry. Your work is safe.",
  "coding-allowance":
    "The Coding allowance is used up. Your code is kept. Resume after the allowance resets or is raised.",
  "stale-request": "This request no longer matches what was saved. Reload and try again.",
  "work-changed":
    "The work changed while this was running. Check its current status, then try again.",
  "namespace-collision": "Two connected tools have the same name. Disable one of them in Settings.",
  "database-state": databaseFailureMessage,
  unreachable: unreachableMessage,
};

function messageForReason(reason: CommandErrorReason | undefined) {
  return reason && Object.hasOwn(reasonMessages, reason) ? reasonMessages[reason] : undefined;
}

// Provider and network failures arrive as codes. Only stored failure text passes through these
// rules, never a message that quotes a title or other text a person wrote.
const providerRules: readonly (readonly [RegExp, string])[] = [
  [
    /rate_limit_exceeded|exceeded (?:the )?token rate limit|too many requests|\b429\b/i,
    reasonMessages["rate-limited"],
  ],
  [
    /invalid[_ ]api[_ ]key|incorrect api key|authentication[_ ]error|^unauthorized|(?:^|\b(?:http|status|code|error)[\s:=]*)401\b/i,
    reasonMessages["provider-auth"],
  ],
  [
    /insufficient[_ ]quota|exceeded your current quota|credit balance is too low/i,
    reasonMessages["provider-quota"],
  ],
  [
    /context[_ ]length|maximum context|prompt is too long|too many tokens/i,
    reasonMessages["context-too-long"],
  ],
  [
    /overloaded|service unavailable|internal server error|server_error|(?:^|\b(?:http|status|code|error)[\s:=]*)(?:500|502|503|504|529)\b/i,
    reasonMessages["provider-unavailable"],
  ],
  [
    /econnreset|econnrefused|etimedout|enotfound|socket hang up|fetch failed|network error|request timed out|connection timed out/i,
    reasonMessages["provider-network"],
  ],
  [/^Kabiro Coding allowance paused subsequent inference\./, reasonMessages["coding-allowance"]],
];

// Messages written for the server's own bookkeeping. Each rule names the situation in words a
// person can act on, so identities, commands and changed authority never show.
const plainRules: readonly (readonly [RegExp, string])[] = [
  [/server function call failed|^request failed with \d+$/i, genericFailure],
  [
    /\b(identity|command)\b.*\b(reused|already used|different input|changed input|belongs to (another|different)|changed|invalid)\b|\baction key already\b|\b(changed input|different input|changed target|changed its original)\b|\bbelongs to (different|another) (input|work|document|request)\b/i,
    reasonMessages["stale-request"],
  ],
  [
    /\b(authority|ownership)\b.*\b(changed|expired|expiring|revoked)\b|\bno longer owns\b|\blost (execution )?ownership\b|\blease expired\b/i,
    reasonMessages["work-changed"],
  ],
  [/namespace collision/i, reasonMessages["namespace-collision"]],
  [
    /^(Type|Reference|Syntax|Range)Error\b|\b(?:is not a function|is not iterable|is not defined|Cannot read propert(?:y|ies)|Cannot destructure property|(?:null|undefined) is not an object)\b/i,
    genericFailure,
  ],
  // Map raw internal transport/availability errors to plain language while letting
  // actionable diagnostics (OOM, ImagePull, digest, build, quota) pass through.
  [
    /\bopenbao\b.*(?:\b(?:unavailable|sealed|timeout|refused|reset|unreachable|http\s*5\d\d)\b)/i,
    "The secrets store is temporarily unavailable. Ask a System Manager to check it, then try again.",
  ],
  [
    /\bsubstrate\b.*(?:\b(?:unavailable|timeout|refused|reset|unreachable|deadline|econn)\b)/i,
    "The workspace service is temporarily unavailable. Try again in a moment.",
  ],
  [
    /\bforgejo\b.*(?:\b(?:unavailable|timeout|refused|reset|unreachable|http\s*5\d\d|econn)\b)/i,
    "The source repository service could not complete that request. Try again.",
  ],
];

// Scrub embedded secrets (Bearer/Basic tokens, Basic auth URLs, key/password
// pairs including JSON-quoted values) without erasing actionable diagnostics.
function scrubSensitiveCredentials(message: string): string {
  return message
    .replace(/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, "$1$2:[redacted]@")
    .replace(
      /\b((?:api[_-]?key|token|secret|password|authorization)["']?\s*[=:]\s*["']?)[^\s,;'"&]{8,}/gi,
      "$1[redacted]",
    );
}

/** Replaces transport, runtime and bookkeeping error text with a sentence a person can act on. */
export function plainErrorMessage(message: string, reason?: CommandErrorReason) {
  const mapped = messageForReason(reason);
  if (mapped) return mapped;
  if (/^Failed query:/i.test(message)) return databaseFailureMessage;
  if (/failed to fetch|networkerror|load failed|network request failed/i.test(message))
    return unreachableMessage;
  for (const [pattern, replacement] of plainRules) if (pattern.test(message)) return replacement;
  return scrubSensitiveCredentials(
    message.replace(/\bruntime attempts?\b/gi, (match) =>
      match.toLowerCase().endsWith("s") ? "workspaces" : "workspace",
    ),
  );
}

/** Plain wording for a stored failure, which can also carry provider codes. */
export function plainFailureMessage(message: string, reason?: CommandErrorReason) {
  const mapped = messageForReason(reason);
  if (mapped) return mapped;
  if (/^Failed query:/i.test(message)) return databaseFailureMessage;
  for (const [pattern, replacement] of providerRules) if (pattern.test(message)) return replacement;
  return plainErrorMessage(message);
}

/** Plain wording for a thrown error, preferring a typed CommandError reason over regex matching. */
export function plainErrorFor(cause: unknown): string {
  if (cause instanceof CommandError) {
    const mapped = messageForReason(cause.reason);
    if (mapped) return mapped;
    return cause.message.trim().length > 0 ? plainErrorMessage(cause.message) : genericFailure;
  }
  if (
    cause instanceof TypeError ||
    cause instanceof ReferenceError ||
    cause instanceof SyntaxError ||
    cause instanceof RangeError
  ) {
    if (/failed to fetch|networkerror|load failed|network request failed/i.test(cause.message))
      return unreachableMessage;
    return genericFailure;
  }
  if (cause instanceof Error) {
    return cause.message.trim().length > 0 ? plainErrorMessage(cause.message) : genericFailure;
  }
  if (typeof cause === "string" && cause.trim().length > 0) {
    return plainErrorMessage(cause);
  }
  return genericFailure;
}
