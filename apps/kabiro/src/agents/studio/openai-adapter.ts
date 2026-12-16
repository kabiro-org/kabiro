export type OpenAiStreamTarget = {
  modelId: string;
  outputText: string;
  inputTokens: number | null;
  outputTokens: number | null;
};

export type OpenAiStreamCallbacks = {
  onDelta?: ((text: string) => void) | undefined;
};

const MAX_OPENAI_OUTPUT_CHARS = 512 * 1024;
const MAX_OPENAI_SSE_BUFFER_CHARS = 256 * 1024;

function appendBoundedOutput(
  acc: OpenAiStreamTarget,
  text: string,
  callbacks: OpenAiStreamCallbacks,
) {
  const remaining = MAX_OPENAI_OUTPUT_CHARS - acc.outputText.length;
  if (remaining <= 0 || text.length === 0) return;
  const slice = text.length > remaining ? text.slice(0, remaining) : text;
  acc.outputText += slice;
  callbacks.onDelta?.(slice);
}

function applyOpenAiSseLine(
  line: string,
  acc: OpenAiStreamTarget,
  callbacks: OpenAiStreamCallbacks,
) {
  if (!line.startsWith("data:")) return;
  const data = line.slice(5).trim();
  if (!data || data === "[DONE]") return;
  let chunk: {
    model?: unknown;
    error?: { message?: unknown };
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>;
  };
  try {
    chunk = JSON.parse(data) as typeof chunk;
  } catch {
    return;
  }
  if (typeof chunk.error?.message === "string" && chunk.error.message.trim()) {
    throw new Error(chunk.error.message.trim());
  }
  if (typeof chunk.model === "string" && chunk.model.trim()) acc.modelId = chunk.model.trim();
  const delta = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content;
  if (typeof delta === "string" && delta.length > 0) {
    appendBoundedOutput(acc, delta, callbacks);
  }
  if (typeof chunk.usage?.prompt_tokens === "number") acc.inputTokens = chunk.usage.prompt_tokens;
  if (typeof chunk.usage?.completion_tokens === "number")
    acc.outputTokens = chunk.usage.completion_tokens;
}

export async function consumeOpenAiSse(
  body: ReadableStream<Uint8Array>,
  acc: OpenAiStreamTarget,
  callbacks: OpenAiStreamCallbacks,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const idx = buffer.indexOf("\n");
        if (idx === -1) break;
        applyOpenAiSseLine(buffer.slice(0, idx).trim(), acc, callbacks);
        buffer = buffer.slice(idx + 1);
      }
      if (buffer.length > MAX_OPENAI_SSE_BUFFER_CHARS) {
        throw new Error("OpenAI-compatible SSE line exceeded maximum buffer size");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) applyOpenAiSseLine(buffer.trim(), acc, callbacks);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function applyOpenAiJsonPayload(
  payload: Record<string, unknown> | null,
  acc: OpenAiStreamTarget,
  callbacks: OpenAiStreamCallbacks,
): boolean {
  const choices = Array.isArray(payload?.["choices"])
    ? (payload["choices"] as Array<{ message?: { content?: unknown } }>)
    : [];
  const content = choices[0]?.message?.content;
  if (typeof content !== "string") return false;
  if (typeof payload?.["model"] === "string" && payload["model"].trim())
    acc.modelId = payload["model"].trim();
  acc.outputText = "";
  appendBoundedOutput(acc, content, callbacks);
  const usage = payload?.["usage"] as
    | { prompt_tokens?: unknown; completion_tokens?: unknown }
    | undefined;
  if (typeof usage?.prompt_tokens === "number") acc.inputTokens = usage.prompt_tokens;
  if (typeof usage?.completion_tokens === "number") acc.outputTokens = usage.completion_tokens;
  return true;
}
