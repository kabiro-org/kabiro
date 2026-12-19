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

export function modelExecutionBound(cause: unknown): "input" | "requests" | undefined {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const record = current as Record<string, unknown>;
    if (record["name"] === "ModelExecutionBoundError" && typeof record["message"] === "string") {
      if (record["message"].startsWith("Model input bound reached.")) return "input";
      if (record["message"].startsWith("Model requests bound reached.")) return "requests";
    }
    current = record["cause"];
  }
  return undefined;
}

type ModelPromptMessage = Message | Message.Input;
export type ModelPrompt = ModelPromptMessage[];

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

function toCleanJsonSchema(schema: z.ZodType, io?: "input") {
  const out = z.toJSONSchema(schema, io ? { io } : undefined) as Record<string, unknown>;
  delete out["$schema"];
  return out;
}

function toToolResultValue(
  rawResult: unknown,
  toModelOutput: ModelToolDef["toModelOutput"],
): ToolResultPart["result"] {
  if (toModelOutput) {
    const out = toModelOutput(rawResult);
    return {
      type: "content",
      value: out.value.map((part) =>
        part.type === "image-data"
          ? {
              type: "file" as const,
              uri: `data:${part.mediaType};base64,${part.data}`,
              mime: part.mediaType,
            }
          : { type: "text" as const, text: part.text },
      ),
    };
  }
  if (typeof rawResult === "string") return { type: "text", value: rawResult };
  return { type: "json", value: rawResult ?? null };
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
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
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

const STREAM_IDLE_TIMEOUT_MS = 90_000;

function buildStreamRequest(params: {
  model: LanguageModel;
  system: string;
  messages: ModelPrompt;
  tools: ReturnType<typeof tool>[];
  toolChoice: "auto" | "none" | "required" | undefined;
  maxOutputTokens: number | undefined;
  affinity: string | undefined;
}) {
  return {
    model: params.model,
    system: params.system,
    messages: params.messages,
    ...(params.tools.length
      ? { tools: params.tools, toolChoice: params.toolChoice ?? "auto" }
      : {}),
    ...(params.maxOutputTokens !== undefined ? { maxTokens: params.maxOutputTokens } : {}),
    ...(params.affinity ? { affinity: params.affinity } : {}),
  };
}

async function runSingleStreamStep(params: {
  model: LanguageModel;
  system: string;
  messages: ModelPrompt;
  tools: ReturnType<typeof tool>[];
  toolChoice: "auto" | "none" | "required" | undefined;
  maxOutputTokens: number | undefined;
  affinity: string | undefined;
  signal: AbortSignal;
  onDelta: ((chunk: string) => void) | undefined;
  idleTimeoutMs: number;
}) {
  let stepText = "";
  const toolCalls: ParsedToolCall[] = [];
  const seenToolIDs = new Set<string>();
  let usage: Usage | undefined;
  let finishReason = "unknown";
  let assistantMessage: Message | undefined;
  let headers: Record<string, string> | undefined;
  let receivedAnyEvent = false;
  let timedOut = false;

  const idleController = new AbortController();
  const stepSignal = AbortSignal.any([params.signal, idleController.signal]);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      idleController.abort(new Error("Model provider response stalled before completing"));
    }, params.idleTimeoutMs);
  };
  resetIdleTimer();

  try {
    const events = ai.stream(buildStreamRequest(params), {
      signal: stepSignal,
      middleware: async (request, next) => {
        // Disable keep-alive reuse on outbound provider calls so cloud load balancers
        // (e.g. Azure Front Door) cannot silently blackhole idle pooled sockets.
        const nextHeaders = new Headers(request.headers);
        nextHeaders.set("connection", "close");
        const response = await next(new Request(request, { headers: nextHeaders }));
        headers = Object.fromEntries(response.headers.entries());
        resetIdleTimer();
        return response;
      },
    });

    for await (const event of events) {
      params.signal.throwIfAborted();
      resetIdleTimer();
      receivedAnyEvent = true;
      if (event.type === "text-delta") {
        stepText += event.text;
        if (event.text) params.onDelta?.(event.text);
      } else if (event.type === "tool-input-error") {
        seenToolIDs.add(event.id);
        toolCalls.push({
          toolCallId: event.id,
          toolName: event.name,
          args: {},
          parseError: `Invalid JSON arguments for tool call: ${event.raw.slice(0, 200)}`,
        });
      } else if (event.type === "tool-call" && !seenToolIDs.has(event.id)) {
        seenToolIDs.add(event.id);
        toolCalls.push({ toolCallId: event.id, toolName: event.name, args: event.input ?? {} });
      } else if (event.type === "finish") {
        usage = event.usage;
        finishReason = event.reason;
        assistantMessage = event.message;
      }
    }
  } catch (cause) {
    if (timedOut && !params.signal.aborted) {
      throw Object.assign(new Error("Model provider response stalled before completing"), {
        stalledBeforeOutput: !receivedAnyEvent && !stepText && toolCalls.length === 0,
        cause,
      });
    }
    throw cause;
  } finally {
    clearTimeout(idleTimer);
  }

  if (assistantMessage && !stepText) {
    stepText = assistantMessage.content
      .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
      .map((part) => part.text)
      .join("");
  }
  return { stepText, toolCalls, usage, finishReason, assistantMessage, headers };
}

async function streamModelStep(params: {
  model: LanguageModel;
  system: string;
  messages: ModelPrompt;
  tools: ReturnType<typeof tool>[];
  toolChoice: "auto" | "none" | "required" | undefined;
  maxOutputTokens: number | undefined;
  affinity: string | undefined;
  signal: AbortSignal;
  onDelta: ((chunk: string) => void) | undefined;
}) {
  try {
    return await runSingleStreamStep({ ...params, idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS });
  } catch (cause) {
    if (
      !params.signal.aborted &&
      cause instanceof Error &&
      (cause as { stalledBeforeOutput?: boolean }).stalledBeforeOutput
    ) {
      return await runSingleStreamStep({ ...params, idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS });
    }
    throw cause;
  }
}

function appendAssistantTurn(
  messages: ModelPrompt,
  step: Awaited<ReturnType<typeof streamModelStep>>,
) {
  if (step.assistantMessage) {
    messages.push(step.assistantMessage);
    return;
  }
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

async function parseOrRepairStructuredOutput(params: {
  finalText: string;
  schema: z.ZodType;
  repairEnabled: boolean;
  maxSteps: number;
  model: LanguageModel;
  systemText: string;
  messages: ModelPrompt;
  steps: ModelStepSummary[];
  maxOutputTokens: number | undefined;
  affinity: string | undefined;
  abortSignal: AbortSignal;
  preparePrompt: ((messages: ModelPrompt) => Promise<ModelPrompt> | ModelPrompt) | undefined;
  prepareStep:
    | ((args: {
        stepNumber: number;
        messages: ModelPrompt;
        systemMessages: readonly unknown[];
      }) => Promise<
        { activeTools?: string[]; toolChoice?: "auto" | "none" | "required" } | undefined
      >)
    | undefined;
  onDelta: ((chunk: string) => void) | undefined;
  onStepFinish: ((step: ModelStepSummary) => Promise<void> | void) | undefined;
}): Promise<{ text: string; object: unknown }> {
  const truncated = params.steps.at(-1)?.finishReason === "length";
  try {
    return {
      text: params.finalText,
      object: parseStructuredLoopOutput(params.finalText, params.schema, truncated),
    };
  } catch (firstError) {
    if (
      !params.repairEnabled ||
      truncated ||
      params.abortSignal.aborted ||
      params.steps.length >= params.maxSteps
    ) {
      throw firstError;
    }
    const issue =
      firstError instanceof z.ZodError
        ? firstError.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
        : firstError instanceof Error
          ? firstError.message
          : "Invalid JSON";
    params.messages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: `Your previous response did not match the required JSON schema (${issue.slice(0, 400)}). Return ONLY a single valid JSON object matching the schema, with no prose or markdown fences.`,
        },
      ],
    });
    const preparedMessages = params.preparePrompt
      ? await params.preparePrompt(params.messages)
      : params.messages;
    await params.prepareStep?.({
      stepNumber: params.steps.length,
      messages: preparedMessages,
      systemMessages: [params.systemText],
    });
    const repair = await streamModelStep({
      model: params.model,
      system: params.systemText,
      messages: preparedMessages,
      tools: [],
      toolChoice: "none",
      maxOutputTokens: params.maxOutputTokens,
      affinity: params.affinity,
      signal: params.abortSignal,
      onDelta: params.onDelta,
    });
    const repairSummary: ModelStepSummary = {
      usage: repair.usage ?? {},
      finishReason: repair.finishReason,
      headers: repair.headers,
      toolCalls: [],
      toolResults: [],
    };
    params.steps.push(repairSummary);
    await params.onStepFinish?.(repairSummary);
    return {
      text: repair.stepText,
      object: parseStructuredLoopOutput(
        repair.stepText,
        params.schema,
        repair.finishReason === "length",
      ),
    };
  }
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

  for (let stepNumber = 0; stepNumber < options.maxSteps; stepNumber++) {
    options.abortSignal.throwIfAborted();
    const preparedMessages = options.preparePrompt
      ? await options.preparePrompt(messages)
      : messages;
    const stepConfig = await options.prepareStep?.({
      stepNumber,
      messages: preparedMessages,
      systemMessages: [systemText],
    });
    const activeSet = stepConfig?.activeTools ? new Set(stepConfig.activeTools) : undefined;
    const activeTools = toolEntries
      .filter(([name]) => !activeSet || activeSet.has(name))
      .map(([name, def]) =>
        tool({
          name,
          description: def.description,
          input: toCleanJsonSchema(def.inputSchema, "input"),
        }),
      );

    const step = await streamModelStep({
      model: options.model,
      system: systemText,
      messages: preparedMessages,
      tools: activeTools,
      toolChoice: stepConfig?.toolChoice,
      maxOutputTokens: options.maxOutputTokens,
      affinity: options.affinity,
      signal: options.abortSignal,
      onDelta: options.onDelta,
    });
    appendAssistantTurn(messages, step);

    const { parts: toolParts, results: toolResults } = step.toolCalls.length
      ? await runToolCalls(step.toolCalls, options.tools, options.abortSignal)
      : { parts: [], results: [] };
    if (toolParts.length) messages.push({ role: "tool", content: toolParts });

    const summary: ModelStepSummary = {
      usage: step.usage ?? {},
      finishReason: step.finishReason,
      headers: step.headers,
      toolCalls: step.toolCalls.map(({ toolCallId, toolName, args }) => ({
        toolCallId,
        toolName,
        args,
      })),
      toolResults,
    };
    steps.push(summary);
    await options.onStepFinish?.(summary);
    if (step.toolCalls.length === 0) {
      finalText = step.stepText;
      break;
    }
  }

  if (!options.outputSchema) return { text: finalText, object: undefined, steps };
  const resolved = await parseOrRepairStructuredOutput({
    finalText,
    schema: options.outputSchema,
    repairEnabled: Boolean(options.repairStructuredOutput),
    maxSteps: options.maxSteps,
    model: options.model,
    systemText,
    messages,
    steps,
    maxOutputTokens: options.maxOutputTokens,
    affinity: options.affinity,
    abortSignal: options.abortSignal,
    preparePrompt: options.preparePrompt,
    prepareStep: options.prepareStep,
    onDelta: options.onDelta,
    onStepFinish: options.onStepFinish,
  });
  return { text: resolved.text, object: resolved.object, steps };
}

export function nativeInputSize(input: {
  messages: readonly unknown[];
  systemMessages: readonly unknown[];
  maxMediaBytes?: number;
}) {
  let mediaBytes = 0;
  const serialized = JSON.stringify(
    [input.systemMessages, input.messages],
    (_key, value: unknown) => {
      if (!value || typeof value !== "object" || !input.maxMediaBytes) return value;
      const part = value as Record<string, unknown>;
      const isFileImage =
        part["type"] === "file" &&
        typeof part["mime"] === "string" &&
        part["mime"].startsWith("image/") &&
        typeof part["uri"] === "string" &&
        part["uri"].startsWith("data:");
      if (isFileImage) {
        const uri = part["uri"] as string;
        mediaBytes += Math.ceil((uri.replace(/^data:[^,]+,/, "").length * 3) / 4);
        return { ...part, uri: "[bounded image]" };
      }
      const isImage =
        part["type"] === "image-data" ||
        part["type"] === "image" ||
        (part["type"] === "file" &&
          typeof part["mediaType"] === "string" &&
          part["mediaType"].startsWith("image/"));
      if (!isImage) return value;
      const media = part["data"] ?? part["image"];
      const bytes =
        typeof media === "string" &&
        /^(?:data:image\/[a-z+.-]+;base64,)?[A-Za-z0-9+/=\r\n]+$/.test(media)
          ? Math.ceil((media.replace(/^data:[^,]+,/, "").length * 3) / 4)
          : media instanceof Uint8Array
            ? media.byteLength
            : undefined;
      if (bytes === undefined) return value;
      mediaBytes += bytes;
      return {
        ...part,
        ...(part["data"] ? { data: "[bounded image]" } : { image: "[bounded image]" }),
      };
    },
  );
  return { textBytes: Buffer.byteLength(serialized), mediaBytes };
}

export function nativeStepGuard(input: {
  signal: AbortSignal;
  maxInputBytes: number;
  maxMediaBytes?: number;
  requests?: { remaining: number };
}) {
  return async (step: { messages: readonly unknown[]; systemMessages: readonly unknown[] }) => {
    input.signal.throwIfAborted();
    const size = nativeInputSize({
      messages: step.messages,
      systemMessages: step.systemMessages,
      ...(input.maxMediaBytes ? { maxMediaBytes: input.maxMediaBytes } : {}),
    });
    if (size.textBytes > input.maxInputBytes || size.mediaBytes > (input.maxMediaBytes ?? 0))
      throw new ModelExecutionBoundError("input");
    if (input.requests) {
      if (input.requests.remaining <= 0) throw new ModelExecutionBoundError("requests");
      input.requests.remaining--;
    }
  };
}

// A definite provider refusal proves no useful result was accepted. A 5xx,
// lost connection or timeout may have consumed inference and stays uncertain.
export function knownModelRejection(cause: unknown) {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    if (current instanceof AIError) {
      const reason = current.reason;
      const status = "status" in reason ? reason.status : undefined;
      if (
        (typeof status === "number" && [400, 401, 403, 404, 413, 422, 429].includes(status)) ||
        [
          "InvalidRequestError",
          "AuthenticationError",
          "RateLimitError",
          "QuotaExceededError",
          "ContentPolicyError",
        ].includes(reason._tag)
      ) {
        return true;
      }
    }
    const record = current as Record<string, unknown>;
    if (record["name"] === "ModelExecutionBoundError") return true;
    const status = record["statusCode"] ?? record["status"];
    if (typeof status === "number" && [400, 401, 403, 404, 413, 422, 429].includes(status))
      return true;
    current = record["cause"];
  }
  return false;
}
