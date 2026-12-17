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

function parseStructuredLoopOutput(finalText: string, schema: z.ZodType, truncated: boolean) {
  const trimmed = finalText.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i.exec(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse((fenced?.[1] ?? trimmed).trim());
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

async function runSingleStreamStep(params: {
  model: LanguageModel;
  system: string;
  messages: ModelPrompt;
  tools: ReturnType<typeof tool>[];
  toolChoice: "auto" | "none" | "required" | undefined;
  maxOutputTokens: number | undefined;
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
    const events = ai.stream(
      {
        model: params.model,
        system: params.system,
        messages: params.messages,
        ...(params.tools.length
          ? { tools: params.tools, toolChoice: params.toolChoice ?? "auto" }
          : {}),
        ...(params.maxOutputTokens !== undefined ? { maxTokens: params.maxOutputTokens } : {}),
      },
      {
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
      },
    );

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

export async function runModelLoop(options: {
  model: LanguageModel;
  system: string;
  prompt?: string;
  messages?: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  tools?: Record<string, ModelToolDef>;
  outputSchema?: z.ZodType;
  maxSteps: number;
  maxOutputTokens?: number;
  abortSignal: AbortSignal;
  preparePrompt?: (messages: ModelPrompt) => Promise<ModelPrompt> | ModelPrompt;
  prepareStep?: (args: {
    stepNumber: number;
    messages: ModelPrompt;
    systemMessages: readonly unknown[];
  }) => Promise<{ activeTools?: string[]; toolChoice?: "auto" | "none" | "required" } | undefined>;
  onStepFinish?: (step: ModelStepSummary) => Promise<void> | void;
  onDelta?: (chunk: string) => void;
  onText?: (text: string) => Promise<void> | void;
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

  const object = options.outputSchema
    ? parseStructuredLoopOutput(
        finalText,
        options.outputSchema,
        steps.at(-1)?.finishReason === "length",
      )
    : undefined;
  if (options.onText && finalText) await options.onText(finalText);
  return { text: finalText, object, steps };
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
