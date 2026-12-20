import {
  AIError,
  ai,
  type LanguageModel,
  type Message,
  type ToolResultPart,
  tool,
  type Usage,
} from "@opencode/ai";
import { z } from "zod";

export class ModelExecutionBoundError extends Error {
  constructor(bound: "input" | "requests") {
    super(`Model ${bound} bound reached. No additional provider request was started.`);
    this.name = "ModelExecutionBoundError";
  }
}

function walkCauseChain<T>(
  cause: unknown,
  match: (node: unknown, rec: Record<string, unknown>) => T | undefined,
): T | undefined {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const rec = current as Record<string, unknown>;
    const hit = match(current, rec);
    if (hit !== undefined) return hit;
    current = rec["cause"];
  }
  return undefined;
}

export const modelExecutionBound = (cause: unknown) =>
  walkCauseChain<"input" | "requests">(cause, (_node, rec) => {
    if (rec["name"] !== "ModelExecutionBoundError" || typeof rec["message"] !== "string")
      return undefined;
    if (rec["message"].startsWith("Model input bound reached.")) return "input";
    if (rec["message"].startsWith("Model requests bound reached.")) return "requests";
    return undefined;
  });

export type ModelPrompt = Array<Message | Message.Input>;
export type ModelToolDef = {
  description: string;
  inputSchema: z.ZodType;
  execute: (args: unknown) => Promise<unknown>;
  toModelOutput?: (raw: unknown) => {
    type: "content";
    value: Array<
      { type: "text"; text: string } | { type: "image-data"; data: string; mediaType: string }
    >;
  };
};
export type ModelStepSummary = {
  usage: Usage | { raw?: unknown; inputTokens?: unknown; outputTokens?: unknown };
  finishReason: string;
  headers?: Record<string, string> | undefined;
  toolCalls: Array<{ toolCallId: string; toolName: string; args: unknown }>;
  toolResults: Array<{
    toolCallId: string;
    toolName: string;
    args: unknown;
    result: unknown;
    isError: boolean;
  }>;
};

type ParsedToolCall = { toolCallId: string; toolName: string; args: unknown; parseError?: string };
type StreamStepParams = {
  model: LanguageModel;
  system: string;
  messages: ModelPrompt;
  tools: ReturnType<typeof tool>[];
  toolChoice: "auto" | "none" | "required" | undefined;
  maxOutputTokens: number | undefined;
  affinity: string | undefined;
  signal: AbortSignal;
  onDelta: ((chunk: string) => void) | undefined;
};

const toCleanJsonSchema = (schema: z.ZodType, io?: "input") => {
  const out = z.toJSONSchema(schema, io ? { io } : undefined) as Record<string, unknown>;
  delete out["$schema"];
  return out;
};

function toToolResultValue(
  rawResult: unknown,
  toModelOutput: ModelToolDef["toModelOutput"],
): ToolResultPart["result"] {
  if (toModelOutput)
    return {
      type: "content",
      value: toModelOutput(rawResult).value.map((part) =>
        part.type === "image-data"
          ? {
              type: "file" as const,
              uri: `data:${part.mediaType};base64,${part.data}`,
              mime: part.mediaType,
            }
          : { type: "text" as const, text: part.text },
      ),
    };
  return typeof rawResult === "string"
    ? { type: "text", value: rawResult }
    : { type: "json", value: rawResult ?? null };
}

async function runToolCalls(
  toolCalls: readonly ParsedToolCall[],
  tools: Record<string, ModelToolDef> | undefined,
  signal: AbortSignal,
) {
  const results: ModelStepSummary["toolResults"] = [];
  const failCall = (tc: ParsedToolCall, msg: string): ToolResultPart => {
    results.push({
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      args: tc.args,
      result: msg,
      isError: true,
    });
    return {
      type: "tool-result",
      id: tc.toolCallId,
      name: tc.toolName,
      result: { type: "error", value: msg },
    };
  };
  const parts = await Promise.all(
    toolCalls.map(async (tc): Promise<ToolResultPart> => {
      const def = tools?.[tc.toolName];
      if (!def) return failCall(tc, `Unknown tool: ${tc.toolName}`);
      if (tc.parseError) return failCall(tc, tc.parseError);
      try {
        const parsedArgs = def.inputSchema.parse(tc.args);
        const rawResult = await def.execute(parsedArgs);
        results.push({
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          args: parsedArgs,
          result: rawResult,
          isError: false,
        });
        return {
          type: "tool-result",
          id: tc.toolCallId,
          name: tc.toolName,
          result: toToolResultValue(rawResult, def.toModelOutput),
        };
      } catch (cause) {
        if (signal.aborted) throw cause;
        return failCall(tc, cause instanceof Error ? cause.message : String(cause));
      }
    }),
  );
  return { parts, results };
}

function parseJsonCandidate(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /```(?:json)?\s*\n([\s\S]*?)\n?```/i.exec(trimmed);
    if (fenced?.[1]) return JSON.parse(fenced[1].trim());
    const [start, end] = [trimmed.indexOf("{"), trimmed.lastIndexOf("}")];
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new SyntaxError("Structured output is not valid JSON");
  }
}

function parseStructuredLoopOutput(finalText: string, schema: z.ZodType, truncated: boolean) {
  let parsed: unknown;
  try {
    parsed = parseJsonCandidate(finalText);
  } catch (cause) {
    throw Object.assign(
      new Error(truncated ? "Structured output truncated" : "Structured output is not valid JSON", {
        cause,
      }),
      {
        id: truncated
          ? "STRUCTURED_OUTPUT_TRUNCATED"
          : "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
      },
    );
  }
  const checked = schema.safeParse(parsed);
  if (checked.success) return checked.data;
  if (truncated)
    throw Object.assign(new Error("Structured output truncated", { cause: checked.error }), {
      id: "STRUCTURED_OUTPUT_TRUNCATED",
    });
  throw checked.error;
}

type StreamStepState = {
  stepText: string;
  toolCalls: ParsedToolCall[];
  seenToolIDs: Set<string>;
  usage: Usage | undefined;
  finishReason: string;
  assistantMessage: Message | undefined;
};

function applyStreamEvent(
  state: StreamStepState,
  event: Awaited<ReturnType<typeof ai.stream>> extends AsyncIterable<infer E> ? E : never,
  onDelta: ((chunk: string) => void) | undefined,
) {
  if (event.type === "text-delta") {
    state.stepText += event.text;
    if (event.text) onDelta?.(event.text);
  } else if (event.type === "tool-input-error") {
    state.seenToolIDs.add(event.id);
    state.toolCalls.push({
      toolCallId: event.id,
      toolName: event.name,
      args: {},
      parseError: `Invalid JSON arguments for tool call: ${event.raw.slice(0, 200)}`,
    });
  } else if (event.type === "tool-call" && !state.seenToolIDs.has(event.id)) {
    state.seenToolIDs.add(event.id);
    state.toolCalls.push({ toolCallId: event.id, toolName: event.name, args: event.input ?? {} });
  } else if (event.type === "finish") {
    state.usage = event.usage;
    state.finishReason = event.reason;
    state.assistantMessage = event.message;
  }
}

async function runSingleStreamStep(params: StreamStepParams) {
  const state: StreamStepState = {
    stepText: "",
    toolCalls: [],
    seenToolIDs: new Set<string>(),
    usage: undefined,
    finishReason: "unknown",
    assistantMessage: undefined,
  };
  let headers: Record<string, string> | undefined;
  let [receivedAnyEvent, timedOut] = [false, false];
  const idleController = new AbortController();
  const stepSignal = AbortSignal.any([params.signal, idleController.signal]);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      idleController.abort(new Error("Model provider response stalled before completing"));
    }, 90_000);
  };
  resetIdleTimer();
  try {
    const events = ai.stream(
      {
        model: params.model,
        system: params.system,
        messages: params.messages,
        ...(params.tools.length
          ? { tools: params.tools, toolChoice: params.toolChoice ?? "auto" }
          : {}),
        ...(params.maxOutputTokens !== undefined ? { maxTokens: params.maxOutputTokens } : {}),
        ...(params.affinity ? { affinity: params.affinity } : {}),
      },
      {
        signal: stepSignal,
        middleware: async (request, next) => {
          const nextHeaders = new Headers(request.headers);
          nextHeaders.set("connection", "close");
          const response = await next(new Request(request, { headers: nextHeaders }));
          headers = Object.fromEntries(response.headers.entries());
          resetIdleTimer();
          return response;
        },
      },
    );
    for await (const event of events) {
      params.signal.throwIfAborted();
      resetIdleTimer();
      receivedAnyEvent = true;
      applyStreamEvent(state, event, params.onDelta);
    }
  } catch (cause) {
    if (timedOut && !params.signal.aborted)
      throw Object.assign(new Error("Model provider response stalled before completing"), {
        stalledBeforeOutput: !receivedAnyEvent && !state.stepText && !state.toolCalls.length,
        cause,
      });
    throw cause;
  } finally {
    clearTimeout(idleTimer);
  }
  if (state.assistantMessage && !state.stepText)
    state.stepText = state.assistantMessage.content
      .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("");
  return { ...state, headers };
}

async function streamModelStep(params: StreamStepParams) {
  try {
    return await runSingleStreamStep(params);
  } catch (cause) {
    if (
      !params.signal.aborted &&
      cause instanceof Error &&
      (cause as { stalledBeforeOutput?: boolean }).stalledBeforeOutput
    )
      return runSingleStreamStep(params);
    throw cause;
  }
}

function appendAssistantTurn(
  messages: ModelPrompt,
  step: Awaited<ReturnType<typeof streamModelStep>>,
) {
  if (step.assistantMessage) return void messages.push(step.assistantMessage);
  if (!step.stepText && !step.toolCalls.length) return;
  messages.push({
    role: "assistant",
    content: [
      ...(step.stepText ? [{ type: "text" as const, text: step.stepText }] : []),
      ...step.toolCalls.map((tc) => ({
        type: "tool-call" as const,
        id: tc.toolCallId,
        name: tc.toolName,
        input: tc.args,
      })),
    ],
  });
}

export async function runModelLoop(options: {
  model: LanguageModel;
  system: string;
  prompt?: string;
  messages?: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  tools?: Record<string, ModelToolDef>;
  outputSchema?: z.ZodType;
  repairStructuredOutput?: boolean;
  maxSteps: number;
  maxOutputTokens?: number;
  affinity?: string;
  abortSignal: AbortSignal;
  preparePrompt?: (messages: ModelPrompt) => Promise<ModelPrompt> | ModelPrompt;
  prepareStep?: (args: {
    stepNumber: number;
    messages: ModelPrompt;
    systemMessages: readonly unknown[];
  }) => Promise<{ activeTools?: string[]; toolChoice?: "auto" | "none" | "required" } | undefined>;
  onStepFinish?: (step: ModelStepSummary) => Promise<void> | void;
  onDelta?: (chunk: string) => void;
}): Promise<{ text: string; object: unknown; steps: ModelStepSummary[] }> {
  const toolEntries = Object.entries(options.tools ?? {});
  const jsonOutputSchema = options.outputSchema
    ? toCleanJsonSchema(options.outputSchema)
    : undefined;
  const systemText = jsonOutputSchema
    ? `${options.system}\n\nRespond with a single valid JSON object matching this schema:\n${JSON.stringify(jsonOutputSchema)}`
    : options.system;
  const messages: ModelPrompt = options.messages
    ? options.messages.map((m) => ({ role: m.role, content: [{ type: "text", text: m.content }] }))
    : [{ role: "user", content: [{ type: "text", text: options.prompt ?? "" }] }];
  const steps: ModelStepSummary[] = [];
  let finalText = "";

  async function executeStep(stepNumber: number, allowTools: boolean) {
    const preparedMessages = options.preparePrompt
      ? await options.preparePrompt(messages)
      : messages;
    const stepConfig = await options.prepareStep?.({
      stepNumber,
      messages: preparedMessages,
      systemMessages: [systemText],
    });
    const activeSet = stepConfig?.activeTools ? new Set(stepConfig.activeTools) : undefined;
    const activeTools = allowTools
      ? toolEntries
          .filter(([name]) => !activeSet || activeSet.has(name))
          .map(([name, def]) =>
            tool({
              name,
              description: def.description,
              input: toCleanJsonSchema(def.inputSchema, "input"),
            }),
          )
      : [];
    const step = await streamModelStep({
      model: options.model,
      system: systemText,
      messages: preparedMessages,
      tools: activeTools,
      toolChoice: allowTools ? stepConfig?.toolChoice : "none",
      maxOutputTokens: options.maxOutputTokens,
      affinity: options.affinity,
      signal: options.abortSignal,
      onDelta: options.onDelta,
    });
    const { parts: toolParts, results: toolResults } =
      allowTools && step.toolCalls.length
        ? await runToolCalls(step.toolCalls, options.tools, options.abortSignal)
        : { parts: [], results: [] };
    if (allowTools) {
      appendAssistantTurn(messages, step);
      if (toolParts.length) messages.push({ role: "tool", content: toolParts });
    }
    const summary: ModelStepSummary = {
      usage: step.usage ?? {},
      finishReason: step.finishReason,
      headers: step.headers,
      toolCalls: allowTools
        ? step.toolCalls.map(({ toolCallId, toolName, args }) => ({ toolCallId, toolName, args }))
        : [],
      toolResults,
    };
    steps.push(summary);
    await options.onStepFinish?.(summary);
    return step;
  }

  for (let stepNumber = 0; stepNumber < options.maxSteps; stepNumber++) {
    options.abortSignal.throwIfAborted();
    const step = await executeStep(stepNumber, true);
    if (!step.toolCalls.length) {
      finalText = step.stepText;
      break;
    }
  }

  if (!options.outputSchema) return { text: finalText, object: undefined, steps };
  const truncated = steps.at(-1)?.finishReason === "length";
  try {
    return {
      text: finalText,
      object: parseStructuredLoopOutput(finalText, options.outputSchema, truncated),
      steps,
    };
  } catch (firstError) {
    if (
      !options.repairStructuredOutput ||
      truncated ||
      options.abortSignal.aborted ||
      steps.length >= options.maxSteps
    )
      throw firstError;
    const issue =
      firstError instanceof z.ZodError
        ? firstError.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
        : firstError instanceof Error
          ? firstError.message
          : "Invalid JSON";
    messages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: `Your previous response did not match the required JSON schema (${issue.slice(0, 400)}). Return ONLY a single valid JSON object matching the schema, with no prose or markdown fences.`,
        },
      ],
    });
    const repair = await executeStep(steps.length, false);
    return {
      text: repair.stepText,
      object: parseStructuredLoopOutput(
        repair.stepText,
        options.outputSchema,
        repair.finishReason === "length",
      ),
      steps,
    };
  }
}

function isImageMediaField(part: Record<string, unknown>, key: string, raw: unknown): boolean {
  if (
    part["type"] === "file" &&
    typeof part["mime"] === "string" &&
    part["mime"].startsWith("image/") &&
    key === "uri" &&
    typeof raw === "string" &&
    raw.startsWith("data:")
  )
    return true;
  return (
    (key === "data" || key === "image") &&
    (part["type"] === "image-data" ||
      part["type"] === "image" ||
      (part["type"] === "file" &&
        typeof part["mediaType"] === "string" &&
        part["mediaType"].startsWith("image/")))
  );
}

export function nativeInputSize(input: {
  messages: readonly unknown[];
  systemMessages: readonly unknown[];
  maxMediaBytes?: number;
}) {
  let [mediaBytes, extraBytes] = [0, 0];
  const countMedia = Boolean(input.maxMediaBytes);
  const serialized = JSON.stringify([input.systemMessages, input.messages], function (key, value) {
    const raw = this && typeof this === "object" ? (this as Record<string, unknown>)[key] : value;
    if (
      countMedia &&
      this &&
      typeof this === "object" &&
      isImageMediaField(this as Record<string, unknown>, key, raw)
    ) {
      if (raw instanceof Uint8Array) mediaBytes += raw.byteLength;
      else if (typeof raw === "string") {
        const comma = raw.startsWith("data:") ? raw.indexOf(",") : -1;
        mediaBytes += Math.ceil(((comma >= 0 ? raw.length - comma - 1 : raw.length) * 3) / 4);
      }
      return "";
    }
    if (raw instanceof Uint8Array) {
      extraBytes += raw.byteLength;
      return "";
    }
    return value;
  });
  return { textBytes: Buffer.byteLength(serialized ?? "") + extraBytes, mediaBytes };
}

const REJECT_STATUSES = [400, 401, 403, 404, 413, 422, 429];
const REJECT_TAGS = [
  "InvalidRequestError",
  "AuthenticationError",
  "RateLimitError",
  "QuotaExceededError",
  "ContentPolicyError",
];

// A definite provider refusal proves no useful result was accepted. A 5xx,
// lost connection or timeout may have consumed inference and stays uncertain.
export const knownModelRejection = (cause: unknown) =>
  Boolean(
    walkCauseChain<boolean>(cause, (node, rec) => {
      if (node instanceof AIError) {
        const status = "status" in node.reason ? node.reason.status : undefined;
        if (
          (typeof status === "number" && REJECT_STATUSES.includes(status)) ||
          REJECT_TAGS.includes(node.reason._tag)
        )
          return true;
      }
      if (rec["name"] === "ModelExecutionBoundError") return true;
      const status = rec["statusCode"] ?? rec["status"];
      return typeof status === "number" && REJECT_STATUSES.includes(status) ? true : undefined;
    }),
  );
