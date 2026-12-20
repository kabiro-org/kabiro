import { redactSecrets } from "#domain/schema-primitives";

const STATUS_BY_CODE = {
  invalid: 400,
  unauthenticated: 401,
  forbidden: 403,
  "not-found": 404,
  conflict: 409,
  unavailable: 503,
} as const;
type CommandErrorCode = keyof typeof STATUS_BY_CODE;

export const unreachableMessage =
  "Kabiro could not reach the server. Check your connection, then try again.";
export const genericFailure = "Kabiro could not complete that action. Try again.";
export const sessionExpiredMessage =
  "Your session expired. Reload to sign in again—your drafts are saved.";
const databaseFailureMessage =
  "Kabiro could not confirm its saved state. Check the current status before starting another action.";

const reasonMessages = {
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
} as const;
export type CommandErrorReason = keyof typeof reasonMessages;

export class CommandError extends Error {
  readonly reason?: CommandErrorReason;

  constructor(
    readonly code: CommandErrorCode,
    message: string,
    options?: { reason?: CommandErrorReason; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CommandError";
    if (options?.reason !== undefined) this.reason = options.reason;
  }

  get status() {
    return STATUS_BY_CODE[this.code];
  }
}

/** True when a call failed only because the network or server was briefly unreachable. */
export const isUnreachable = (cause: unknown) =>
  (cause instanceof CommandError && cause.reason === "unreachable") ||
  (cause instanceof Error && cause.message === unreachableMessage);

const NETWORK_FETCH_RE = /failed to fetch|networkerror|load failed|network request failed/i;
const reasonText = (reason?: CommandErrorReason) =>
  reason && Object.hasOwn(reasonMessages, reason) ? reasonMessages[reason] : undefined;

const providerPatterns: Partial<Record<CommandErrorReason, RegExp>> = {
  "rate-limited":
    /rate_limit_exceeded|exceeded (?:the )?token rate limit|too many requests|\b429\b/i,
  "provider-auth":
    /invalid[_ ]api[_ ]key|incorrect api key|authentication[_ ]error|^unauthorized|(?:^|\b(?:http|status|code|error)[\s:=]*)401\b/i,
  "provider-quota": /insufficient[_ ]quota|exceeded your current quota|credit balance is too low/i,
  "context-too-long": /context[_ ]length|maximum context|prompt is too long|too many tokens/i,
  "provider-unavailable":
    /overloaded|service unavailable|internal server error|server_error|(?:^|\b(?:http|status|code|error)[\s:=]*)(?:500|502|503|504|529)\b/i,
  "provider-network":
    /econnreset|econnrefused|etimedout|enotfound|socket hang up|fetch failed|network error|request timed out|connection timed out/i,
  "coding-allowance": /^Kabiro Coding allowance paused subsequent inference\./,
};

const plainRules: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Failed query:/i, databaseFailureMessage],
  [NETWORK_FETCH_RE, unreachableMessage],
  [/server function call failed|^request failed with \d+$/i, genericFailure],
  [
    /\b(identity|command)\b.*\b(reused|already used|different input|changed input|belongs to (another|different)|changed|invalid)\b|\baction key already\b|\b(changed input|different input|changed target|changed its original)\b|\bbelongs to (different|another) (input|work|document|request)\b/i,
    reasonMessages["stale-request"],
  ],
  [
    /\b(authority|ownership)\b.*\b(changed|expired|expiring|revoked)\b|\bno longer owns\b|\blost (execution )?ownership\b/i,
    reasonMessages["work-changed"],
  ],
  [/namespace collision/i, reasonMessages["namespace-collision"]],
  [
    /^(Type|Reference|Syntax|Range)Error\b|\b(?:is not a function|is not iterable|is not defined|Cannot read propert(?:y|ies)|Cannot destructure property|(?:null|undefined) is not an object)\b/i,
    genericFailure,
  ],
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

/** Replaces transport, runtime and bookkeeping error text with a sentence a person can act on. */
export function plainErrorMessage(message: string, reason?: CommandErrorReason) {
  return (
    reasonText(reason) ??
    plainRules.find(([re]) => re.test(message))?.[1] ??
    redactSecrets(
      message.replace(/\bruntime attempts?\b/gi, (m) =>
        m.toLowerCase().endsWith("s") ? "workspaces" : "workspace",
      ),
    )
  );
}

/** Plain wording for a stored failure, which can also carry provider codes. */
export function plainFailureMessage(message: string, reason?: CommandErrorReason) {
  const mapped = reasonText(reason);
  if (mapped) return mapped;
  if (/^Failed query:/i.test(message)) return databaseFailureMessage;
  for (const [key, re] of Object.entries(providerPatterns) as [CommandErrorReason, RegExp][])
    if (re.test(message)) return reasonMessages[key];
  return plainErrorMessage(message);
}

const JS_RUNTIME_ERRORS = [TypeError, ReferenceError, SyntaxError, RangeError];

/** Plain wording for a thrown error, preferring a typed CommandError reason over regex matching. */
export function plainErrorFor(cause: unknown): string {
  if (cause instanceof CommandError) {
    const mapped = reasonText(cause.reason);
    if (mapped) return mapped;
  } else if (JS_RUNTIME_ERRORS.some((Ctor) => cause instanceof Ctor)) {
    return NETWORK_FETCH_RE.test((cause as Error).message) ? unreachableMessage : genericFailure;
  }
  const msg = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  return msg.trim() ? plainErrorMessage(msg) : genericFailure;
}
