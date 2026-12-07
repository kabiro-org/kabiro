import type { ProcessLLMRequestArgs, Processor } from "@mastra/core/processors";
import { codeReadInput } from "../knowledge/contracts";
import { nativeInputSize, nativeStepGuard } from "../models/execution-policy";

type Prompt = ProcessLLMRequestArgs["prompt"];
type ToolMessage = Extract<Prompt[number], { role: "tool" }>;
type JsonToolOutput = Extract<ToolMessage["content"][number]["output"], { type: "json" }>["value"];
const maximumInputBytes = 256 * 1024;
const maximumMediaBytes = 16 * 1024 * 1024;

const COMPACTABLE_READ_TOOLS = new Set([
  "readProject",
  "read_project",
  "searchProject",
  "search_project",
  "findCode",
  "attachment_list",
]);

function compactReadCodeOutput(value: unknown, input: unknown) {
  const target = codeReadInput.safeParse(input);
  if (!target.success) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (typeof (value as Record<string, unknown>)["body"] !== "string") return undefined;
  return {
    ...(value as Record<string, unknown>),
    body: "[Earlier immutable source text omitted from this model request. The complete result remains cached for this turn. Call readCode with the same arguments to inspect it again; this marker is not source evidence.]",
    sourceTextOmittedFromPrompt: true,
    reread: { tool: "readCode", arguments: target.data },
  };
}

function compactProjectReadOutput(toolName: string, value: unknown, input: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const record = Array.isArray(value) ? undefined : (value as Record<string, unknown>);
  if (record && typeof record["body"] === "string") {
    return {
      ...record,
      body: `[Earlier ${toolName} text omitted from this model request. The complete result remains cached for this turn. Call ${toolName} with the same arguments to inspect it again; this marker is not source evidence.]`,
      sourceTextOmittedFromPrompt: true,
      reread: { tool: toolName, arguments: input },
    };
  }
  if (record && typeof record["content"] === "string" && record["content"].length > 400) {
    return {
      ...record,
      content: `[Earlier ${toolName} content omitted from this model request. The complete result remains cached for this turn. Call ${toolName} with the same arguments to inspect it again; this marker is not source evidence.]`,
      sourceTextOmittedFromPrompt: true,
      reread: { tool: toolName, arguments: input },
    };
  }
  if (Array.isArray(value) && value.length > 0) {
    return {
      omittedEntries: value.length,
      note: `[Earlier ${toolName} listing omitted from this model request. The complete result remains cached for this turn. Call ${toolName} with the same arguments to inspect it again.]`,
      sourceTextOmittedFromPrompt: true,
      reread: { tool: toolName, arguments: input },
    };
  }
  return undefined;
}

type CompactionSelector = (
  toolName: string,
  value: unknown,
  input: unknown,
) => Record<string, unknown> | undefined;

type CallEntry = { toolName: string; input: unknown };

function tryCompactToolPart(params: {
  part: ToolMessage["content"][number] | undefined;
  latestCalls: ReadonlySet<string>;
  calls: ReadonlyMap<string, CallEntry>;
  select: CompactionSelector;
}): { replacement: ToolMessage["content"][number]; saved: number } | undefined {
  const { part, latestCalls, calls, select } = params;
  if (!part || latestCalls.has(part.toolCallId)) return undefined;
  const call = calls.get(part.toolCallId);
  if (call?.toolName !== part.toolName || part.output.type !== "json") return undefined;
  const output = select(part.toolName, part.output.value, call.input);
  if (!output) return undefined;
  const saved =
    Buffer.byteLength(JSON.stringify(part.output.value)) -
    Buffer.byteLength(JSON.stringify(output));
  if (saved <= 0) return undefined;
  return {
    replacement: { ...part, output: { type: "json", value: output as JsonToolOutput } },
    saved,
  };
}

function runCompactionPass(params: {
  projected: Prompt[number][];
  bytes: number;
  latestCalls: ReadonlySet<string>;
  calls: ReadonlyMap<string, CallEntry>;
  select: CompactionSelector;
}): { done: boolean; bytes: number } {
  const { projected, latestCalls, calls, select } = params;
  let bytes = params.bytes;
  for (let messageIndex = 0; messageIndex < projected.length; messageIndex++) {
    const message = projected[messageIndex];
    if (message?.role !== "tool") continue;
    for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
      const compacted = tryCompactToolPart({
        part: message.content[partIndex],
        latestCalls,
        calls,
        select,
      });
      if (!compacted) continue;
      const previous = projected[messageIndex];
      if (previous?.role !== "tool") continue;
      const content = [...previous.content];
      content[partIndex] = compacted.replacement;
      projected[messageIndex] = { ...previous, content };
      bytes -= compacted.saved;
      if (bytes <= maximumInputBytes) return { done: true, bytes };
    }
  }
  return { done: false, bytes };
}

/** Project only older immutable reads; never change retained messages or tool execution. */
export function compactResearchPrompt(prompt: Prompt): Prompt {
  const size = (messages: Prompt) =>
    nativeInputSize({ messages, systemMessages: [], maxMediaBytes: maximumMediaBytes }).textBytes;
  const bytes = size(prompt);
  if (bytes <= maximumInputBytes) return prompt;
  const calls = new Map<string, CallEntry>();
  let latestCalls = new Set<string>();
  for (const message of prompt) {
    if (message.role !== "assistant") continue;
    const stepCalls = message.content.filter((part) => part.type === "tool-call");
    if (!stepCalls.length) continue;
    latestCalls = new Set(stepCalls.map((part) => part.toolCallId));
    for (const part of stepCalls)
      calls.set(part.toolCallId, { toolName: part.toolName, input: part.input });
  }
  const projected = [...prompt];

  // Pass 1: compact older readCode pages first (largest immutable text payloads).
  const firstPass = runCompactionPass({
    projected,
    bytes,
    latestCalls,
    calls,
    select: (toolName, value, input) =>
      toolName === "readCode" ? compactReadCodeOutput(value, input) : undefined,
  });
  if (firstPass.done) return projected;

  // Pass 2: if still above bound, compact older read-only project/search results.
  runCompactionPass({
    projected,
    bytes: firstPass.bytes,
    latestCalls,
    calls,
    select: (toolName, value, input) =>
      COMPACTABLE_READ_TOOLS.has(toolName)
        ? compactProjectReadOutput(toolName, value, input)
        : undefined,
  });

  // The unchanged guard rejects an oversized core, latest batch or other tool
  // output. Never clip authored decisions, images, mutations or unknown results.
  return projected;
}

export function createResearchContextProcessor(input: {
  signal: AbortSignal;
  authorize?: (() => Promise<void>) | undefined;
}) {
  const guard = nativeStepGuard({
    ...input,
    maxInputBytes: maximumInputBytes,
    maxMediaBytes: maximumMediaBytes,
  });
  return {
    id: "kabiro-project-research-context",
    async processLLMRequest({ prompt }) {
      const projected = compactResearchPrompt(prompt);
      await guard({ messages: projected, systemMessages: [] });
      return { prompt: projected };
    },
  } satisfies Processor;
}
