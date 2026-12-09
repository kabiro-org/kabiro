import { isStructuredOutputFailure } from "#domain/conversation";
import { ModelExecutionBoundError } from "../../agents/models/execution-policy";
import { modelProbeFailure } from "../../agents/models/probe-result";

export class WikiHumanEditConflict extends Error {
  constructor() {
    super("Wiki generation overlaps human text edits");
    this.name = "WikiHumanEditConflict";
  }
}

export class WikiStructuredResultError extends Error {
  constructor() {
    super("Structured output validation failed for the Wiki result");
    this.name = "WikiStructuredResultError";
  }
}

export class WikiTopicPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WikiTopicPlanError";
  }
}

export class WikiTopicCoverageError extends WikiTopicPlanError {
  constructor(issues: readonly string[]) {
    super(`Wiki topic plan omits essential reader coverage: ${issues.join("\n")}`);
    this.name = "WikiTopicCoverageError";
  }
}

export class WikiTopicQualityError extends Error {
  constructor(
    readonly slug: string,
    readonly issues: readonly string[],
  ) {
    super("Wiki topic failed bounded quality checks");
    this.name = "WikiTopicQualityError";
  }
}

export class WikiSourceEvidenceError extends Error {
  constructor(paths: readonly string[]) {
    super(`Research cites unread source: ${paths.slice(0, 8).join(", ")}`);
    this.name = "WikiSourceEvidenceError";
  }
}

function providerErrorMessage(current: object): string | undefined {
  if ("name" in current && current.name === "ModelExecutionBoundError")
    return "The Wiki update reached its configured model execution bounds. No additional provider request was started. Saved pages are retained.";
  // A Forge or storage HTTP refusal is not a model failure. Only the native
  // provider error may select these static, content-free diagnostics.
  if (!("name" in current) || current.name !== "AI_APICallError") return undefined;
  const status = "statusCode" in current ? current.statusCode : undefined;
  if (typeof status === "number" && status >= 500 && status <= 599)
    return "The Wiki provider could not complete its request because of a server error. Kabiro did not automatically repeat the request. Saved pages are retained.";
  switch (modelProbeFailure(current)) {
    case "invalid-credentials":
      return "The Wiki provider rejected its configured credentials. Check the model connection. Saved pages are retained.";
    case "model-denied":
      return "The Wiki model is not available on the configured connection or access was refused. Saved pages are retained.";
    case "rate-limited":
      return "The Wiki provider rate limit was reached. Saved pages are retained. Retry the update when capacity is available.";
    case "unsupported":
      return "The Wiki provider rejected the request for the configured model. Check the model connection and selected model. Saved pages are retained.";
    default:
      return undefined;
  }
}

// These are Kabiro-owned failures. Never publish model prose, provider errors,
// source paths, request bodies or credentials as a generation diagnostic.
export function wikiGenerationFailureMessage(cause: unknown, fallback: string) {
  if (cause instanceof WikiHumanEditConflict)
    return "A Wiki update overlaps human edits. That page was not overwritten. Review its text before retrying.";
  if (cause instanceof WikiStructuredResultError || isStructuredOutputFailure(cause))
    return "The Wiki result did not match its required format. Saved pages are retained; retry the update.";
  if (cause instanceof WikiTopicCoverageError)
    return "The Wiki plan did not cover essential reader guidance. Saved pages are retained; retry the update.";
  if (cause instanceof WikiTopicPlanError)
    return "The Wiki topic plan contains invalid or repeated topics or references. Saved pages are retained; retry the update.";
  if (cause instanceof WikiTopicQualityError)
    return "A Wiki draft did not pass source and quality checks. Saved pages are retained; retry the update.";
  if (cause instanceof WikiSourceEvidenceError)
    return "Wiki research cited source it had not inspected. Saved pages are retained; retry the update.";
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const providerMessage = providerErrorMessage(current);
    if (providerMessage) return providerMessage;
    current = "cause" in current ? current.cause : undefined;
  }
  return fallback;
}

export function rejectedWikiStructuredResult(cause: unknown): unknown {
  if (!isStructuredOutputFailure(cause) || !cause || typeof cause !== "object") return undefined;
  const details = "details" in cause ? cause.details : undefined;
  const value =
    details && typeof details === "object" && "value" in details ? details.value : undefined;
  // Match the existing per-step input bound. Do not truncate a rejected result
  // or let diagnostics bypass the next model step's normal byte guard.
  if (typeof value !== "string" || Buffer.byteLength(value) > 1024 * 1024) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export type StructuredFailure = {
  kind: "truncated" | "empty" | "invalid" | "malformed";
  /** Zod issue paths and codes only, never the model's text. */
  issues: string[];
  chars?: number;
};

function classifyFailureKind(
  id: unknown,
  current: StructuredFailure["kind"],
): StructuredFailure["kind"] {
  if (id === "STRUCTURED_OUTPUT_TRUNCATED") return "truncated";
  if (current !== "malformed") return current;
  if (id === "STRUCTURED_OUTPUT_OBJECT_UNDEFINED") return "empty";
  if (id === "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED") return "invalid";
  return current;
}

function recordDetailsLength(details: unknown): number | undefined {
  if (!details || typeof details !== "object") return undefined;
  const value = (details as Record<string, unknown>)["value"];
  return typeof value === "string" ? value.length : undefined;
}

function collectZodIssues(zodIssues: unknown, issues: string[]) {
  if (!Array.isArray(zodIssues) || issues.length) return false;
  for (const issue of zodIssues.slice(0, 6)) {
    const item = issue as { path?: unknown; code?: unknown };
    const path = Array.isArray(item.path) ? item.path.join(".") : "";
    issues.push(`${path || "result"}:${String(item.code ?? "invalid")}`);
  }
  return true;
}

function collectMessageIssues(message: unknown, issues: string[]) {
  if (typeof message !== "string" || issues.length) return;
  for (const match of message.matchAll(/^- (\S+?): (\S+(?: \S+){0,3})/gm)) {
    if (issues.length < 6) issues.push(`${match[1]}:${match[2]?.slice(0, 40)}`);
  }
}

/**
 * Why a structured result was refused. A cut-off answer (finish reason length) and an empty one
 * (the whole output budget spent before any JSON) need a larger budget and a shorter answer,
 * not another identical request.
 */
export function structuredFailure(cause: unknown): StructuredFailure {
  const issues: string[] = [];
  let kind: StructuredFailure["kind"] = "malformed";
  let chars: number | undefined;
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const record = current as Record<string, unknown>;
    chars ??= recordDetailsLength(record["details"]);
    kind = classifyFailureKind(record["id"], kind);
    if (collectZodIssues(record["issues"], issues) && kind === "malformed") kind = "invalid";
    // The SDK error lists each failed path in its text; keep the paths and drop the messages.
    if (kind === "invalid") collectMessageIssues(record["message"], issues);
    current = record["cause"];
  }
  // No object at all reaches validation as one root-level type error: the model spent its
  // output budget before writing any JSON.
  if (kind === "invalid" && issues.length === 1 && issues[0] === "result:invalid_type")
    kind = "empty";
  return { kind, issues, ...(chars === undefined ? {} : { chars }) };
}

export function describeStructuredFailure(failure: StructuredFailure) {
  return `${failure.kind}${failure.chars === undefined ? "" : ` chars=${failure.chars}`}${
    failure.issues.length ? ` issues=${failure.issues.join(",")}` : ""
  }`;
}

type Headers = Record<string, unknown>;

/**
 * A 429 is a definite refusal: the provider charged nothing and started no inference. Returns the
 * requested wait in milliseconds (undefined inside the result when no header names one), or
 * undefined when the failure is anything else, including a 5xx or lost connection.
 */
export function rateLimitRefusal(
  cause: unknown,
  now = Date.now(),
): { waitMs: number | undefined } | undefined {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const record = current as Record<string, unknown>;
    const status = record["statusCode"] ?? record["status"];
    if (status === 429) {
      const headers = (record["responseHeaders"] ?? record["headers"]) as Headers | undefined;
      return { waitMs: headerWait(headers, now) };
    }
    current = record["cause"];
  }
  return undefined;
}

function headerWait(headers: Headers | undefined, now: number) {
  if (!headers || typeof headers !== "object") return undefined;
  const read = (name: string) => {
    for (const [key, value] of Object.entries(headers))
      if (key.toLowerCase() === name && (typeof value === "string" || typeof value === "number"))
        return String(value).trim();
    return undefined;
  };
  const milliseconds = read("retry-after-ms");
  if (milliseconds && /^\d+(?:\.\d+)?$/.test(milliseconds)) return Math.ceil(Number(milliseconds));
  const after = read("retry-after");
  if (!after) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(after)) return Math.ceil(Number(after) * 1000);
  const date = Date.parse(after);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export type RateLimitState = { until: number };

export type RetryOptions = {
  signal: AbortSignal;
  /** Shared by every agent of one generation, so concurrent steps pause together. */
  state: RateLimitState;
  requests?: { remaining: number } | undefined;
  authorize?: (() => Promise<void>) | undefined;
  retries?: number;
  /** A longer requested wait is not retried; the 429 fails the step as before. */
  maximumWaitMs?: number;
  now?: () => number;
  /** Reports each pause, so a generation can tell waiting on the provider from working. */
  onWait?: (milliseconds: number) => void;
};

function sleep(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

type Callable = (options: unknown) => Promise<unknown>;

async function waitForRateLimit(
  state: RateLimitState,
  clock: () => number,
  waited: (milliseconds: number) => Promise<void>,
) {
  for (let wait = state.until - clock(); wait > 0; wait = state.until - clock()) {
    await waited(wait);
  }
}

async function handleRateLimitFailure(params: {
  cause: unknown;
  attempt: number;
  retries: number;
  maximumWait: number;
  options: RetryOptions;
  clock: () => number;
  waited: (milliseconds: number) => Promise<void>;
}) {
  const { cause, attempt, retries, maximumWait, options, clock, waited } = params;
  const refusal = rateLimitRefusal(cause, clock());
  if (!refusal || attempt >= retries) throw cause;
  // Without a stated wait the provider gave no reason to expect a repeat to succeed.
  const wait = refusal.waitMs;
  if (
    wait === undefined ||
    wait > maximumWait ||
    (options.requests && options.requests.remaining <= 0)
  )
    throw cause;
  options.state.until = Math.max(options.state.until, clock() + wait);
  await waited(Math.max(0, options.state.until - clock()));
  await options.authorize?.();
  if (!options.requests) return;
  if (options.requests.remaining <= 0) throw new ModelExecutionBoundError("requests");
  options.requests.remaining--;
}

/**
 * Wraps an AI SDK language model so a 429 waits for Retry-After and repeats the same provider
 * call instead of failing the whole agent run. Only a 429 that names its wait is repeated. Every repeat consumes the shared request budget,
 * is authorized again and stops on abort. Other failures are never retried.
 */
export function retryRateLimited<T>(model: T, options: RetryOptions): T {
  if (!model || typeof model !== "object") return model;
  const source = model as Record<string, unknown>;
  const methods = ["doStream", "doGenerate"].filter((name) => typeof source[name] === "function");
  if (!methods.length) return model;
  const retries = options.retries ?? 4;
  const maximumWait = options.maximumWaitMs ?? 60_000;
  const clock = options.now ?? Date.now;
  const waited = async (milliseconds: number) => {
    const began = clock();
    try {
      await sleep(milliseconds, options.signal);
    } finally {
      options.onWait?.(Math.max(0, clock() - began));
    }
  };
  const wrapped = Object.create(model as object) as T;
  for (const name of methods) {
    const original = source[name] as Callable;
    Object.defineProperty(wrapped, name, {
      configurable: true,
      writable: true,
      value: async (call: unknown) => {
        for (let attempt = 0; ; attempt++) {
          await waitForRateLimit(options.state, clock, waited);
          options.signal.throwIfAborted();
          try {
            return await original.call(model, call);
          } catch (cause) {
            await handleRateLimitFailure({
              cause,
              attempt,
              retries,
              maximumWait,
              options,
              clock,
              waited,
            });
          }
        }
      },
    });
  }
  return wrapped;
}
