import { isStructuredOutputFailure } from "#domain/conversation";
import { ModelExecutionBoundError } from "../../agents/models/execution-policy";
import { modelProbeFailure } from "../../agents/models/probe-result";

export class WikiHumanEditConflict extends Error {
  override readonly name = "WikiHumanEditConflict";
  constructor() {
    super("Wiki generation overlaps human text edits");
  }
}

export class WikiStructuredResultError extends Error {
  override readonly name = "WikiStructuredResultError";
  constructor() {
    super("Structured output validation failed for the Wiki result");
  }
}

export class WikiTopicPlanError extends Error {
  override name = "WikiTopicPlanError";
}

export class WikiTopicCoverageError extends WikiTopicPlanError {
  override name = "WikiTopicCoverageError";
  constructor(issues: readonly string[]) {
    super(`Wiki topic plan omits essential reader coverage: ${issues.join("\n")}`);
  }
}

export class WikiTopicQualityError extends Error {
  override readonly name = "WikiTopicQualityError";
  constructor(
    readonly slug: string,
    readonly issues: readonly string[],
  ) {
    super("Wiki topic failed bounded quality checks");
  }
}

export class WikiSourceEvidenceError extends Error {
  override readonly name = "WikiSourceEvidenceError";
  constructor(paths: readonly string[]) {
    super(`Research cites unread source: ${paths.slice(0, 8).join(", ")}`);
  }
}

const PROBE_MESSAGES: Record<string, string> = {
  "invalid-credentials":
    "The Wiki provider rejected its configured credentials. Check the model connection. Saved pages are retained.",
  "model-denied":
    "The Wiki model is not available on the configured connection or access was refused. Saved pages are retained.",
  "rate-limited":
    "The Wiki provider rate limit was reached. Saved pages are retained. Retry the update when capacity is available.",
  unsupported:
    "The Wiki provider rejected the request for the configured model. Check the model connection and selected model. Saved pages are retained.",
};

// Static, content-free diagnostics so provider errors, source paths, or secrets never leak.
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
    const rec = current as Record<string, unknown>;
    if (rec["name"] === "ModelExecutionBoundError")
      return "The Wiki update reached its configured model execution bounds. No additional provider request was started. Saved pages are retained.";
    if (rec["name"] === "AI_APICallError") {
      const status = rec["statusCode"];
      if (typeof status === "number" && status >= 500 && status <= 599)
        return "The Wiki provider could not complete its request because of a server error. Kabiro did not automatically repeat the request. Saved pages are retained.";
      const message = PROBE_MESSAGES[modelProbeFailure(current) ?? ""];
      if (message) return message;
    }
    current = rec["cause"];
  }
  return fallback;
}

export function rejectedWikiStructuredResult(cause: unknown): unknown {
  if (!isStructuredOutputFailure(cause) || !cause || typeof cause !== "object") return undefined;
  const value = (cause as { details?: { value?: unknown } }).details?.value;
  if (typeof value !== "string" || Buffer.byteLength(value) > 1024 * 1024) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export type StructuredFailure = {
  kind: "truncated" | "empty" | "invalid" | "malformed";
  issues: string[];
  chars?: number;
};

function collectStructuredIssues(rec: Record<string, unknown>, kind: string, issues: string[]) {
  if (issues.length) return false;
  if (Array.isArray(rec["issues"])) {
    for (const issue of rec["issues"].slice(0, 6) as Array<{ path?: unknown; code?: unknown }>) {
      const path = Array.isArray(issue.path) ? issue.path.join(".") : "";
      issues.push(`${path || "result"}:${String(issue.code ?? "invalid")}`);
    }
    return true;
  }
  if (kind === "invalid" && typeof rec["message"] === "string") {
    for (const m of rec["message"].matchAll(/^- (\S+?): (\S+(?: \S+){0,3})/gm))
      if (issues.length < 6) issues.push(`${m[1]}:${m[2]?.slice(0, 40)}`);
  }
  return false;
}

const FAILURE_KINDS: Record<string, StructuredFailure["kind"]> = {
  STRUCTURED_OUTPUT_TRUNCATED: "truncated",
  STRUCTURED_OUTPUT_OBJECT_UNDEFINED: "empty",
  STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED: "invalid",
};

export function structuredFailure(cause: unknown): StructuredFailure {
  const issues: string[] = [];
  let kind: StructuredFailure["kind"] = "malformed";
  let chars: number | undefined;
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const rec = current as Record<string, unknown>;
    const val = (rec["details"] as Record<string, unknown> | undefined)?.["value"];
    if (chars === undefined && typeof val === "string") chars = val.length;
    const mapped = typeof rec["id"] === "string" ? FAILURE_KINDS[rec["id"]] : undefined;
    if (mapped === "truncated" || (mapped && kind === "malformed")) kind = mapped;
    if (collectStructuredIssues(rec, kind, issues) && kind === "malformed") kind = "invalid";
    current = rec["cause"];
  }
  if (kind === "invalid" && issues.length === 1 && issues[0] === "result:invalid_type")
    kind = "empty";
  return { kind, issues, ...(chars === undefined ? {} : { chars }) };
}

export function describeStructuredFailure(failure: StructuredFailure) {
  return `${failure.kind}${failure.chars === undefined ? "" : ` chars=${failure.chars}`}${
    failure.issues.length ? ` issues=${failure.issues.join(",")}` : ""
  }`;
}

export type RateLimitState = { until: number };
export type RetryOptions = {
  signal: AbortSignal;
  state: RateLimitState;
  requests?: { remaining: number } | undefined;
  authorize?: (() => Promise<void>) | undefined;
  retries?: number;
  maximumWaitMs?: number;
  now?: () => number;
  onWait?: (milliseconds: number) => void;
};

function parseRetryAfter(headers: Record<string, unknown> | undefined, now: number) {
  if (!headers || typeof headers !== "object") return undefined;
  const header = (name: string) => {
    const entry = Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
    return typeof entry === "string" || typeof entry === "number"
      ? String(entry).trim()
      : undefined;
  };
  const ms = header("retry-after-ms");
  if (ms && /^\d+(?:\.\d+)?$/.test(ms)) return Math.ceil(Number(ms));
  const after = header("retry-after");
  if (!after) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(after)) return Math.ceil(Number(after) * 1000);
  const date = Date.parse(after);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function rateLimitRefusal(
  cause: unknown,
  now = Date.now(),
): { waitMs: number | undefined } | undefined {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const rec = current as Record<string, unknown>;
    if ((rec["statusCode"] ?? rec["status"]) === 429) {
      const headers = (rec["responseHeaders"] ?? rec["headers"]) as
        | Record<string, unknown>
        | undefined;
      return { waitMs: parseRetryAfter(headers, now) };
    }
    current = rec["cause"];
  }
  return undefined;
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitAfterRefusal(
  cause: unknown,
  attempt: number,
  options: RetryOptions,
  clock: () => number,
  waitMs: (ms: number) => Promise<void>,
) {
  const wait = rateLimitRefusal(cause, clock())?.waitMs;
  if (
    attempt >= (options.retries ?? 4) ||
    wait === undefined ||
    wait > (options.maximumWaitMs ?? 60_000) ||
    (options.requests && options.requests.remaining <= 0)
  )
    throw cause;
  options.state.until = Math.max(options.state.until, clock() + wait);
  await waitMs(Math.max(0, options.state.until - clock()));
  await options.authorize?.();
  if (!options.requests) return;
  if (options.requests.remaining <= 0) throw new ModelExecutionBoundError("requests");
  options.requests.remaining--;
}

export function retryRateLimited<T>(model: T, options: RetryOptions): T {
  if (!model || typeof model !== "object") return model;
  const source = model as Record<string, unknown>;
  const methods = ["doStream", "doGenerate"].filter((name) => typeof source[name] === "function");
  if (!methods.length) return model;
  const clock = options.now ?? Date.now;
  const waitMs = async (ms: number) => {
    const began = clock();
    try {
      await sleep(ms, options.signal);
    } finally {
      options.onWait?.(Math.max(0, clock() - began));
    }
  };
  const wrapped = Object.create(model as object) as T;
  for (const name of methods) {
    const original = source[name] as (call: unknown) => Promise<unknown>;
    Object.defineProperty(wrapped, name, {
      configurable: true,
      writable: true,
      value: async (call: unknown) => {
        for (let attempt = 0; ; attempt++) {
          for (let w = options.state.until - clock(); w > 0; w = options.state.until - clock())
            await waitMs(w);
          options.signal.throwIfAborted();
          try {
            return await original.call(model, call);
          } catch (cause) {
            await waitAfterRefusal(cause, attempt, options, clock, waitMs);
          }
        }
      },
    });
  }
  return wrapped;
}
