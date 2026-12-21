import {
  AIError,
  ai,
  type AssistantMessage,
  isContextOverflow,
  type LanguageModel,
  Message,
  ReasoningPart,
  type StreamEvent,
  TextPart,
  ToolCallPart,
  type ToolInput,
  ToolResultPart,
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
type ModelLoopCompaction = {
  softLimitBytes: number;
  hardLimitBytes: number;
  keepRecentMessages?: number;
  beforeNativeCompact?: () => Promise<boolean> | boolean;
  onCompaction?: (info: {
    mechanism: "native" | "fallback";
    beforeBytes: number;
    afterBytes: number;
    usage?: Usage;
  }) => Promise<void> | void;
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
  compaction?: ModelLoopCompaction;
  prepareStep?: (args: {
    stepNumber: number;
    messages: ModelPrompt;
    systemMessages: readonly unknown[];
  }) => Promise<{ activeTools?: string[]; toolChoice?: "auto" | "none" | "required" } | undefined>;
  onStepFinish?: (step: ModelStepSummary) => Promise<void> | void;
  onDelta?: (chunk: string) => void;
};

const COMPACT_SENTINEL = new Error("Compact conversation before next step");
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

type AssistantPart = AssistantMessage["content"][number];
type TextKind = "text" | "reasoning";

function createStepBuilder() {
  const parts: AssistantPart[] = [];
  const slots: Record<TextKind, Map<string, number>> = { text: new Map(), reasoning: new Map() };
  const makeOf = (k: TextKind) => (k === "text" ? TextPart.make : ReasoningPart.make);
  const put = (
    kind: TextKind,
    id: string,
    text: string | undefined,
    replace: boolean,
    native?: TextPart["native"],
  ) => {
    const map = slots[kind];
    const idx = map.get(id);
    if (idx === undefined) {
      if (text === undefined) return;
      map.set(id, parts.length);
      parts.push(makeOf(kind)(text, native ? { native } : undefined));
      return;
    }
    const prev = parts[idx];
    const prevText = prev?.type === kind ? prev.text : "";
    const nextText = text === undefined ? prevText : replace ? text : `${prevText}${text}`;
    const nextNative = native ?? (prev?.type === kind ? prev.native : undefined);
    parts[idx] = makeOf(kind)(nextText, nextNative ? { native: nextNative } : undefined);
  };
  return {
    put,
    push: (p: AssistantPart) => void parts.push(p),
    build: () => Message.assistant(parts),
  };
}

function extractToolPaths(value: unknown): string[] {
  let parsed = value;
  if (typeof value === "string" && (value.startsWith("[") || value.startsWith("{"))) {
    try {
      parsed = JSON.parse(value);
    } catch {
      return [];
    }
  }
  const paths: string[] = [];
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    const p =
      item && typeof item === "object" ? (item as Record<string, unknown>)["path"] : undefined;
    if (typeof p === "string" && !paths.includes(p)) {
      paths.push(p);
      if (paths.length >= 8) break;
    }
  }
  return paths;
}

function compactToolPart(part: ToolResultPart): ToolResultPart {
  const bytes = Buffer.byteLength(JSON.stringify(part.result) ?? "");
  if (bytes <= 240) return part;
  const payload =
    part.result.type === "json" || part.result.type === "text" ? part.result.value : undefined;
  const paths = extractToolPaths(payload);
  const hint = paths.length ? `; paths: ${paths.join(", ")}` : "";
  return ToolResultPart.make({
    id: part.id,
    name: part.name,
    ...(part.namespace !== undefined ? { namespace: part.namespace } : {}),
    ...(part.providerExecuted !== undefined ? { providerExecuted: part.providerExecuted } : {}),
    ...(part.native !== undefined ? { native: part.native } : {}),
    result: {
      type: part.result.type === "error" ? "error" : "text",
      value: `[compacted ${part.name} output (${bytes} bytes${hint}); call ${part.name} again if needed]`,
    },
  });
}

const compactToolMsg = (m: Message): Message =>
  m.role !== "tool"
    ? m
    : Message.make({
        role: "tool",
        ...(m.id !== undefined ? { id: m.id } : {}),
        content: m.content.map(compactToolPart),
      });

function groupMessageTurns(messages: readonly Message[]): Message[][] {
  const turns: Message[][] = [];
  for (const msg of messages) {
    const prev = turns.at(-1);
    if (msg.role === "tool" && prev) prev.push(msg);
    else turns.push([msg]);
  }
  return turns;
}

export function compactToolHistory(
  messages: readonly Message[],
  options?: {
    targetBytes?: number;
    keepRecentMessages?: number;
    systemMessages?: readonly unknown[];
  },
): Message[] {
  if (messages.length <= 2) return [...messages];
  const systemMessages = options?.systemMessages ?? [];
  const sizeOf = (list: readonly Message[]) =>
    nativeInputSize({ messages: list, systemMessages }).textBytes;
  const cutoff = Math.max(1, messages.length - Math.max(1, options?.keepRecentMessages ?? 4));
  let next = messages.map((m, i) => (i > 0 && i < cutoff ? compactToolMsg(m) : m));
  const target = options?.targetBytes;
  if (target === undefined || sizeOf(next) <= target) return next;
  const [head, ...tail] = next;
  if (!head) return next;
  const turns = groupMessageTurns(tail);
  for (let i = 0; i < turns.length - 1; i++) turns[i] = (turns[i] ?? []).map(compactToolMsg);
  next = [head, ...turns.flat()];
  if (sizeOf(next) <= target) return next;
  while (turns.length > 1 && sizeOf([head, ...turns.flat()]) > target) turns.shift();
  next = [head, ...turns.flat()];
  return sizeOf(next) <= target ? next : next.map((m, i) => (i > 0 ? compactToolMsg(m) : m));
}

async function compactConversation(
  options: LoopOptions,
  nativeTools: ReturnType<typeof toNativeTools>,
  messages: readonly Message[],
  compaction: ModelLoopCompaction,
  targetBytes: number,
) {
  const systemMessages = [options.system];
  const sizeOf = (list: readonly Message[]) =>
    nativeInputSize({ messages: list, systemMessages }).textBytes;
  const fallbackOpts = {
    targetBytes,
    ...(compaction.keepRecentMessages !== undefined
      ? { keepRecentMessages: compaction.keepRecentMessages }
      : {}),
    systemMessages,
  };
  if (ai.canCompact(options.model) && (await compaction.beforeNativeCompact?.()) !== false) {
    const tools = options.outputSchema
      ? [
          ...nativeTools,
          tool({
            name: "generate_object",
            description: "Return the structured result by calling this tool.",
            input: options.outputSchema as ToolInput,
          }),
        ]
      : nativeTools;
    try {
      const res = await ai.compact(
        {
          model: options.model,
          system: options.system,
          messages,
          tools,
          ...(options.affinity ? { affinity: options.affinity } : {}),
        },
        { signal: options.abortSignal },
      );
      if (res.replacement.length > 0) {
        let next = [...res.replacement];
        let afterBytes = sizeOf(next);
        if (afterBytes > compaction.hardLimitBytes) {
          next = compactToolHistory(next, fallbackOpts);
          afterBytes = sizeOf(next);
        }
        return {
          messages: next,
          mechanism: "native" as const,
          afterBytes,
          ...(res.usage ? { usage: res.usage } : {}),
        };
      }
    } catch (err) {
      if (options.abortSignal.aborted) throw err;
    }
  }
  const next = compactToolHistory(messages, fallbackOpts);
  return { messages: next, mechanism: "fallback" as const, afterBytes: sizeOf(next) };
}

type SegmentState = {
  steps: ModelStepSummary[];
  current: ModelStepSummary | undefined;
  messages: Message[];
  completedSteps(): number;
  flush(): Promise<void>;
};
type BuilderRef = { cur: ReturnType<typeof createStepBuilder>; betweenSteps: boolean };

function applyToolEvent(
  ev: Extract<StreamEvent, { type: "tool-call" | "tool-input-error" | "tool-result" }>,
  state: SegmentState,
  ref: BuilderRef,
) {
  if (ev.type !== "tool-result") {
    const input = ev.type === "tool-call" ? (ev.input ?? {}) : {};
    ref.cur.push(
      ToolCallPart.make({
        id: ev.id,
        name: ev.name,
        input,
        ...(ev.namespace !== undefined ? { namespace: ev.namespace } : {}),
        ...(ev.type === "tool-call" && ev.providerExecuted !== undefined
          ? { providerExecuted: ev.providerExecuted }
          : {}),
        ...(ev.type === "tool-call" && ev.native !== undefined ? { native: ev.native } : {}),
      }),
    );
    state.current?.toolCalls.push({ toolCallId: ev.id, toolName: ev.name, args: input });
    return;
  }
  const base = {
    id: ev.id,
    name: ev.name,
    result: ev.result,
    ...(ev.namespace !== undefined ? { namespace: ev.namespace } : {}),
    ...(ev.native !== undefined ? { native: ev.native } : {}),
  };
  if (!ref.betweenSteps) {
    ref.cur.push(
      ToolResultPart.make({
        ...base,
        ...(ev.providerExecuted !== undefined ? { providerExecuted: ev.providerExecuted } : {}),
      }),
    );
    return;
  }
  state.messages.push(Message.tool(base));
  state.current?.toolResults.push({
    toolCallId: ev.id,
    toolName: ev.name,
    isError: ev.result.type === "error",
  });
}

function applyLoopEvent(
  ev: StreamEvent & { readonly object?: unknown },
  state: SegmentState,
  ref: BuilderRef,
  onDelta?: (chunk: string) => void,
) {
  const { cur } = ref;
  switch (ev.type) {
    case "text-start":
    case "reasoning-start":
      return cur.put(ev.type === "text-start" ? "text" : "reasoning", ev.id, "", false, ev.native);
    case "text-delta":
    case "reasoning-delta":
      if (!ev.text) return;
      cur.put(ev.type === "text-delta" ? "text" : "reasoning", ev.id, ev.text, false, ev.native);
      if (ev.type === "text-delta") onDelta?.(ev.text);
      return;
    case "text-end":
    case "reasoning-end":
      return cur.put(
        ev.type === "text-end" ? "text" : "reasoning",
        ev.id,
        ev.text,
        true,
        ev.native,
      );
    case "compaction":
      return cur.push(ev);
    case "tool-call":
    case "tool-input-error":
    case "tool-result":
      return applyToolEvent(ev, state, ref);
    case "step-finish":
      if (state.current)
        [state.current.usage, state.current.finishReason] = [ev.usage ?? {}, ev.reason];
      state.messages.push(cur.build());
      ref.betweenSteps = true;
      return;
  }
}

async function collectLoopEvents(
  events: AsyncIterable<StreamEvent & { readonly object?: unknown }>,
  options: Pick<LoopOptions, "abortSignal" | "onDelta">,
  state: SegmentState,
) {
  let [text, object]: [string, unknown] = ["", undefined];
  const ref: BuilderRef = { cur: createStepBuilder(), betweenSteps: false };
  for await (const ev of events) {
    options.abortSignal.throwIfAborted();
    if (ev.type === "step-start") {
      await state.flush();
      state.current = { usage: {}, finishReason: "unknown", toolCalls: [], toolResults: [] };
      ref.cur = createStepBuilder();
      ref.betweenSteps = false;
    } else if (ev.type === "finish") {
      await state.flush();
      text = ev.message ? Message.text(ev.message) : "";
      if ("object" in ev) object = ev.object;
    } else {
      applyLoopEvent(ev, state, ref, options.onDelta);
    }
  }
  return { text, object, steps: state.steps };
}

async function tryCompactSegment(
  err: unknown,
  options: LoopOptions,
  nativeTools: ReturnType<typeof toNativeTools>,
  state: SegmentState,
  systemMessages: readonly unknown[],
  guard: { compactedAtStep: number },
  segment: { mwError: unknown; compactBytes: number | undefined },
): Promise<boolean> {
  const compaction = options.compaction;
  if (!compaction) return false;
  const stepIndex = state.completedSteps();
  const proactive = segment.compactBytes !== undefined;
  const overflow =
    !proactive &&
    segment.mwError === undefined &&
    isContextOverflow(err) &&
    guard.compactedAtStep !== stepIndex &&
    state.messages.length > 2;
  if (!proactive && !overflow) return false;
  const beforeBytes =
    segment.compactBytes ?? nativeInputSize({ messages: state.messages, systemMessages }).textBytes;
  const targetBytes = proactive
    ? compaction.softLimitBytes
    : Math.min(compaction.softLimitBytes, Math.floor(beforeBytes * 0.5));
  await state.flush();
  const compacted = await compactConversation(
    options,
    nativeTools,
    state.messages,
    compaction,
    targetBytes,
  );
  await compaction.onCompaction?.({
    mechanism: compacted.mechanism,
    beforeBytes,
    afterBytes: compacted.afterBytes,
    ...("usage" in compacted && compacted.usage ? { usage: compacted.usage } : {}),
  });
  if (proactive && compacted.afterBytes > compaction.hardLimitBytes)
    throw new ModelExecutionBoundError("input");
  if (
    !proactive &&
    (compacted.afterBytes >= beforeBytes || compacted.afterBytes > compaction.hardLimitBytes)
  )
    return false;
  state.messages = compacted.messages;
  guard.compactedAtStep = stepIndex;
  return true;
}

function createStepMiddleware(
  options: LoopOptions,
  state: SegmentState,
  systemMessages: readonly unknown[],
  guard: { compactedAtStep: number },
  segment: { mwError: unknown; compactBytes: number | undefined },
) {
  return async (req: Request, next: (r: Request) => Promise<Response>) => {
    const stepNumber = state.completedSteps();
    const compaction = options.compaction;
    if (compaction) {
      const size = nativeInputSize({ messages: state.messages, systemMessages }).textBytes;
      if (
        size >= compaction.softLimitBytes &&
        guard.compactedAtStep !== stepNumber &&
        state.messages.length > 2
      ) {
        segment.compactBytes = size;
        throw COMPACT_SENTINEL;
      }
      if (size > compaction.hardLimitBytes) {
        segment.mwError = new ModelExecutionBoundError("input");
        throw segment.mwError;
      }
    }
    try {
      await options.prepareStep?.({ stepNumber, messages: state.messages, systemMessages });
    } catch (err) {
      segment.mwError = err;
      throw err;
    }
    return next(req);
  };
}

function rethrowLoopError(err: unknown, mwError: unknown, hasSchema: boolean): never {
  if (mwError !== undefined) throw mwError;
  if (hasSchema && err instanceof AIError && err.reason._tag === "InvalidProviderOutput")
    throw structuredError(
      err.message.includes("token limit")
        ? "STRUCTURED_OUTPUT_TRUNCATED"
        : "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
      err.message,
      err,
    );
  throw err;
}

export async function runModelLoop(
  options: LoopOptions,
): Promise<{ text: string; object: unknown; steps: ModelStepSummary[] }> {
  options.abortSignal.throwIfAborted();
  const nativeTools = toNativeTools(options.tools);
  const systemMessages = [options.system];
  const state: SegmentState = {
    steps: [],
    current: undefined,
    messages: [Message.user(options.prompt ?? "")],
    completedSteps: () => state.steps.length + (state.current ? 1 : 0),
    async flush() {
      if (!state.current) return;
      const done = state.current;
      state.current = undefined;
      state.steps.push(done);
      await options.onStepFinish?.(done);
    },
  };
  const guard = { compactedAtStep: -1 };
  const needMiddleware = Boolean(options.prepareStep || options.compaction);

  while (true) {
    options.abortSignal.throwIfAborted();
    const priorSteps = state.steps.length;
    const segment: { mwError: unknown; compactBytes: number | undefined } = {
      mwError: undefined,
      compactBytes: undefined,
    };
    const baseInput = {
      model: options.model,
      system: options.system,
      messages: state.messages,
      tools: nativeTools,
      ...(priorSteps === 0 && options.toolChoice ? { toolChoice: options.toolChoice } : {}),
      ...(options.maxOutputTokens !== undefined ? { maxTokens: options.maxOutputTokens } : {}),
      ...(options.affinity ? { affinity: options.affinity } : {}),
      until: ({ steps: done }: { steps: readonly unknown[] }) =>
        priorSteps + done.length >= options.maxSteps,
    };
    const runOpts = {
      signal: options.abortSignal,
      ...(needMiddleware
        ? { middleware: createStepMiddleware(options, state, systemMessages, guard, segment) }
        : {}),
    };
    const events: AsyncIterable<StreamEvent & { readonly object?: unknown }> = options.outputSchema
      ? ai.loop({ ...baseInput, schema: options.outputSchema }, runOpts)
      : ai.loop(baseInput, runOpts);
    try {
      const result = await collectLoopEvents(events, options, state);
      if (options.outputSchema && result.object === undefined)
        throw structuredError(
          result.steps.at(-1)?.finishReason === "length"
            ? "STRUCTURED_OUTPUT_TRUNCATED"
            : "STRUCTURED_OUTPUT_OBJECT_UNDEFINED",
          "Structured output was not produced within the step limit",
        );
      return result;
    } catch (err) {
      if (await tryCompactSegment(err, options, nativeTools, state, systemMessages, guard, segment))
        continue;
      rethrowLoopError(err, segment.mwError, Boolean(options.outputSchema));
    }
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
