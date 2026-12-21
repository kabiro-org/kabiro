import {
  AIError,
  ai,
  type LanguageModel,
  Message,
  type StreamEvent,
  type ToolInput,
  tool,
  type Usage,
} from "@opencode/ai";
import type { z } from "zod";

export class ModelExecutionBoundError extends Error {
  constructor(bound: "input" | "requests") {
    super(`Model ${bound} bound reached. No additional provider request was started.`);
    this.name = "ModelExecutionBoundError";
  }
}

function walkCause<T>(
  cause: unknown,
  match: (node: unknown, rec: Record<string, unknown>) => T | undefined,
): T | undefined {
  for (let i = 0, cur = cause; i < 8 && cur && typeof cur === "object"; i++) {
    const hit = match(cur, cur as Record<string, unknown>);
    if (hit !== undefined) return hit;
    cur = (cur as Record<string, unknown>)["cause"];
  }
  return undefined;
}

export const modelExecutionBound = (cause: unknown) =>
  walkCause<"input" | "requests">(cause, (_n, r) => {
    if (r["name"] !== "ModelExecutionBoundError" || typeof r["message"] !== "string") return;
    if (r["message"].startsWith("Model input bound reached.")) return "input";
    if (r["message"].startsWith("Model requests bound reached.")) return "requests";
  });

type ModelPrompt = Array<Message | Message.Input>;
export type ModelToolDef = {
  description: string;
  inputSchema: z.ZodType;
  execute: (args: unknown) => Promise<unknown>;
  toModelOutput?: (
    raw: unknown,
  ) => readonly ({ type: "text"; text: string } | { type: "file"; uri: string; mime: string })[];
};
export type ModelStepSummary = {
  usage: Usage | { raw?: unknown; inputTokens?: unknown; outputTokens?: unknown };
  finishReason: string;
  toolCalls: Array<{ toolCallId: string; toolName: string; args: unknown }>;
  toolResults: Array<{ toolCallId: string; toolName: string; isError: boolean }>;
};

type LoopOptions = {
  model: LanguageModel;
  system: string;
  prompt?: string;
  tools?: Record<string, ModelToolDef>;
  toolChoice?: "auto" | "none" | "required";
  outputSchema?: z.ZodType;
  maxSteps: number;
  maxOutputTokens?: number;
  affinity?: string;
  abortSignal: AbortSignal;
  prepareStep?: (args: {
    stepNumber: number;
    messages: ModelPrompt;
    systemMessages: readonly unknown[];
  }) => Promise<{ activeTools?: string[]; toolChoice?: "auto" | "none" | "required" } | undefined>;
  onStepFinish?: (step: ModelStepSummary) => Promise<void> | void;
  onDelta?: (chunk: string) => void;
};

const toNativeTools = (defs: Record<string, ModelToolDef> | undefined) =>
  Object.entries(defs ?? {}).map(([name, def]) => {
    const base = {
      name,
      description: def.description,
      input: def.inputSchema as ToolInput,
      execute: (args: unknown) => def.execute(args),
    };
    const map = def.toModelOutput;
    return map ? tool({ ...base, toModelOutput: ({ output }) => map(output) }) : tool(base);
  });

const structuredError = (id: string, message: string, cause?: unknown) =>
  Object.assign(new Error(message, cause !== undefined ? { cause } : undefined), { id });

async function collectLoopEvents(
  events: AsyncIterable<StreamEvent & { readonly object?: unknown }>,
  options: Pick<LoopOptions, "abortSignal" | "onDelta" | "onStepFinish">,
  accumulated: unknown[],
) {
  const steps: ModelStepSummary[] = [];
  let [text, object]: [string, unknown] = ["", undefined];
  let current: ModelStepSummary | undefined;
  const flush = async () => {
    if (!current) return;
    steps.push(current);
    const done = current;
    current = undefined;
    await options.onStepFinish?.(done);
  };
  for await (const ev of events) {
    options.abortSignal.throwIfAborted();
    switch (ev.type) {
      case "step-start":
        await flush();
        current = { usage: {}, finishReason: "unknown", toolCalls: [], toolResults: [] };
        break;
      case "text-delta":
        if (ev.text) {
          accumulated.push(ev.text);
          options.onDelta?.(ev.text);
        }
        break;
      case "tool-call":
      case "tool-input-error":
        accumulated.push({
          role: "assistant",
          toolCallId: ev.id,
          toolName: ev.name,
          input: ev.type === "tool-call" ? (ev.input ?? {}) : {},
        });
        current?.toolCalls.push({
          toolCallId: ev.id,
          toolName: ev.name,
          args: ev.type === "tool-call" ? (ev.input ?? {}) : {},
        });
        break;
      case "step-finish":
        if (current) [current.usage, current.finishReason] = [ev.usage ?? {}, ev.reason];
        break;
      case "tool-result":
        accumulated.push({
          role: "tool",
          toolCallId: ev.id,
          toolName: ev.name,
          result: ev.result,
        });
        current?.toolResults.push({
          toolCallId: ev.id,
          toolName: ev.name,
          isError: ev.result.type === "error",
        });
        break;
      case "finish":
        await flush();
        text = ev.message ? Message.text(ev.message) : "";
        if ("object" in ev) object = ev.object;
        break;
    }
  }
  return { text, object, steps };
}

export async function runModelLoop(
  options: LoopOptions,
): Promise<{ text: string; object: unknown; steps: ModelStepSummary[] }> {
  options.abortSignal.throwIfAborted();
  const accumulated: unknown[] = [Message.user(options.prompt ?? "")];
  const baseInput = {
    model: options.model,
    system: options.system,
    prompt: options.prompt ?? "",
    tools: toNativeTools(options.tools),
    ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
    ...(options.maxOutputTokens !== undefined ? { maxTokens: options.maxOutputTokens } : {}),
    ...(options.affinity ? { affinity: options.affinity } : {}),
    until: ({ steps: done }: { steps: readonly unknown[] }) => done.length >= options.maxSteps,
  };
  let [stepNumber, mwError]: [number, unknown] = [0, undefined];
  const runOpts = {
    signal: options.abortSignal,
    ...(options.prepareStep
      ? {
          middleware: async (req: Request, next: (r: Request) => Promise<Response>) => {
            try {
              await options.prepareStep?.({
                stepNumber: stepNumber++,
                messages: accumulated as ModelPrompt,
                systemMessages: [options.system],
              });
            } catch (err) {
              mwError = err;
              throw err;
            }
            return next(req);
          },
        }
      : {}),
  };
  const events: AsyncIterable<StreamEvent & { readonly object?: unknown }> = options.outputSchema
    ? ai.loop({ ...baseInput, schema: options.outputSchema }, runOpts)
    : ai.loop(baseInput, runOpts);
  try {
    const result = await collectLoopEvents(events, options, accumulated);
    if (options.outputSchema && result.object === undefined)
      throw structuredError(
        result.steps.at(-1)?.finishReason === "length"
          ? "STRUCTURED_OUTPUT_TRUNCATED"
          : "STRUCTURED_OUTPUT_OBJECT_UNDEFINED",
        "Structured output was not produced within the step limit",
      );
    return result;
  } catch (err) {
    if (mwError !== undefined) throw mwError;
    if (
      options.outputSchema &&
      err instanceof AIError &&
      err.reason._tag === "InvalidProviderOutput"
    )
      throw structuredError(
        err.message.includes("token limit")
          ? "STRUCTURED_OUTPUT_TRUNCATED"
          : "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
        err.message,
        err,
      );
    throw err;
  }
}

const DATA_URI_B64_RE = /^data:[^;,]+;base64,([A-Za-z0-9+/=]+)$/;

export function nativeInputSize(input: {
  messages: readonly unknown[];
  systemMessages: readonly unknown[];
  maxMediaBytes?: number;
}) {
  let mediaBytes = 0;
  const serialized = JSON.stringify([input.systemMessages, input.messages], function (k, v) {
    const raw = this && typeof this === "object" ? (this as Record<string, unknown>)[k] : v;
    if (raw instanceof Uint8Array) {
      mediaBytes += raw.byteLength;
      return "";
    }
    if (typeof raw === "string") {
      const m = DATA_URI_B64_RE.exec(raw);
      if (m?.[1]) {
        const b64 = m[1];
        const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
        mediaBytes += Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
        return "";
      }
    }
    return v;
  });
  return { textBytes: Buffer.byteLength(serialized ?? ""), mediaBytes };
}

const REJECT_STATUSES = [400, 401, 403, 404, 413, 422, 429];
const REJECT_TAGS = [
  "InvalidRequest",
  "Authentication",
  "RateLimit",
  "QuotaExceeded",
  "ContentPolicy",
];

export const knownModelRejection = (cause: unknown) =>
  Boolean(
    walkCause<boolean>(cause, (node, rec) => {
      if (
        node instanceof AIError &&
        ((typeof node.status === "number" && REJECT_STATUSES.includes(node.status)) ||
          REJECT_TAGS.includes(node.reason._tag))
      )
        return true;
      if (rec["name"] === "ModelExecutionBoundError") return true;
      const st = rec["statusCode"] ?? rec["status"];
      return typeof st === "number" && REJECT_STATUSES.includes(st) ? true : undefined;
    }),
  );
