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
  maxInputBytes?: number;
  affinity?: string;
  abortSignal: AbortSignal;
  prepareStep?: (args: { stepNumber: number }) => Promise<void> | void;
  onStepFinish?: (step: ModelStepSummary) => Promise<void> | void;
  onDelta?: (chunk: string) => void;
};

const structuredError = (id: string, message: string, cause?: unknown) =>
  Object.assign(new Error(message, cause !== undefined ? { cause } : undefined), { id });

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

async function consumeLoopEvents(
  events: AsyncIterable<StreamEvent & { readonly object?: unknown }>,
  options: Pick<LoopOptions, "abortSignal" | "onDelta">,
  state: {
    current: ModelStepSummary | undefined;
    flush: () => Promise<void>;
  },
) {
  let [text, object]: [string, unknown] = ["", undefined];
  let betweenSteps = false;
  for await (const ev of events) {
    options.abortSignal.throwIfAborted();
    switch (ev.type) {
      case "step-start":
        await state.flush();
        state.current = { usage: {}, finishReason: "unknown", toolCalls: [], toolResults: [] };
        betweenSteps = false;
        break;
      case "text-delta":
        if (ev.text) options.onDelta?.(ev.text);
        break;
      case "tool-call":
      case "tool-input-error":
        state.current?.toolCalls.push({
          toolCallId: ev.id,
          toolName: ev.name,
          args: ev.type === "tool-call" ? (ev.input ?? {}) : {},
        });
        break;
      case "tool-result":
        if (betweenSteps)
          state.current?.toolResults.push({
            toolCallId: ev.id,
            toolName: ev.name,
            isError: ev.result.type === "error",
          });
        break;
      case "step-finish":
        if (state.current)
          [state.current.usage, state.current.finishReason] = [ev.usage ?? {}, ev.reason];
        betweenSteps = true;
        break;
      case "finish":
        await state.flush();
        text = ev.message ? Message.text(ev.message) : "";
        if ("object" in ev) object = ev.object;
        break;
    }
  }
  await state.flush();
  return { text, object };
}

export async function runModelLoop(
  options: LoopOptions,
): Promise<{ text: string; object: unknown; steps: ModelStepSummary[] }> {
  options.abortSignal.throwIfAborted();
  if (
    options.maxInputBytes !== undefined &&
    Buffer.byteLength(options.system) + Buffer.byteLength(options.prompt ?? "") >
      options.maxInputBytes
  )
    throw new ModelExecutionBoundError("input");

  const steps: ModelStepSummary[] = [];
  const state = {
    current: undefined as ModelStepSummary | undefined,
    async flush() {
      if (!state.current) return;
      const done = state.current;
      state.current = undefined;
      steps.push(done);
      await options.onStepFinish?.(done);
    },
  };
  let mwError: unknown;
  const middleware =
    options.prepareStep || options.maxInputBytes !== undefined
      ? async (req: Request, next: (r: Request) => Promise<Response>) => {
          try {
            if (
              options.maxInputBytes !== undefined &&
              (await req.clone().arrayBuffer()).byteLength > options.maxInputBytes
            )
              throw new ModelExecutionBoundError("input");
            await options.prepareStep?.({ stepNumber: steps.length + (state.current ? 1 : 0) });
          } catch (err) {
            mwError = err;
            throw err;
          }
          return next(req);
        }
      : undefined;

  const baseInput = {
    model: options.model,
    system: options.system,
    messages: [Message.user(options.prompt ?? "")],
    tools: toNativeTools(options.tools),
    ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
    ...(options.maxOutputTokens !== undefined ? { maxTokens: options.maxOutputTokens } : {}),
    ...(options.affinity ? { affinity: options.affinity } : {}),
    until: ({ steps: done }: { steps: readonly unknown[] }) => done.length >= options.maxSteps,
  };
  const runOpts = { signal: options.abortSignal, ...(middleware ? { middleware } : {}) };
  const events: AsyncIterable<StreamEvent & { readonly object?: unknown }> = options.outputSchema
    ? ai.loop({ ...baseInput, schema: options.outputSchema }, runOpts)
    : ai.loop(baseInput, runOpts);

  try {
    const { text, object } = await consumeLoopEvents(events, options, state);
    if (options.outputSchema && object === undefined)
      throw structuredError(
        steps.at(-1)?.finishReason === "length"
          ? "STRUCTURED_OUTPUT_TRUNCATED"
          : "STRUCTURED_OUTPUT_OBJECT_UNDEFINED",
        "Structured output was not produced within the step limit",
      );
    return { text, object, steps };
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
