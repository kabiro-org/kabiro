export type OpenAiStreamTarget = {
  modelId: string;
  outputText: string;
  inputTokens: number | null;
  outputTokens: number | null;
};

export type OpenAiStreamCallbacks = {
  onDelta?: ((text: string) => void) | undefined;
};

const MAX_OUTPUT_CHARS = 512 * 1024;
const MAX_SSE_BUFFER_CHARS = 256 * 1024;

export function appendBoundedOutput(
  acc: { outputText: string },
  text: string,
  callbacks: OpenAiStreamCallbacks,
) {
  const remaining = MAX_OUTPUT_CHARS - acc.outputText.length;
  if (remaining <= 0 || text.length === 0) return;
  const slice = text.length > remaining ? text.slice(0, remaining) : text;
  acc.outputText += slice;
  callbacks.onDelta?.(slice);
}

export async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  delimiter: "\n" | "\n\n",
  onChunk: (chunk: string) => boolean | undefined,
  onOverflow: () => void,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const normalize = (raw: string) => (delimiter === "\n\n" ? raw.replace(/\r\n/g, "\n") : raw);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += normalize(decoder.decode(value, { stream: true }));
      for (let idx = buf.indexOf(delimiter); idx !== -1; idx = buf.indexOf(delimiter)) {
        const stop = onChunk(buf.slice(0, idx));
        buf = buf.slice(idx + delimiter.length);
        if (stop) return;
      }
      if (buf.length > MAX_SSE_BUFFER_CHARS) {
        onOverflow();
        return;
      }
    }
    buf += normalize(decoder.decode());
    if (buf.trim()) onChunk(buf);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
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
  if (typeof chunk.error?.message === "string" && chunk.error.message.trim())
    throw new Error(chunk.error.message.trim());
  if (typeof chunk.model === "string" && chunk.model.trim()) acc.modelId = chunk.model.trim();
  const delta = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content;
  if (typeof delta === "string" && delta.length > 0) appendBoundedOutput(acc, delta, callbacks);
  if (typeof chunk.usage?.prompt_tokens === "number") acc.inputTokens = chunk.usage.prompt_tokens;
  if (typeof chunk.usage?.completion_tokens === "number")
    acc.outputTokens = chunk.usage.completion_tokens;
}

export function consumeOpenAiSse(
  body: ReadableStream<Uint8Array>,
  acc: OpenAiStreamTarget,
  callbacks: OpenAiStreamCallbacks,
) {
  return consumeSseStream(
    body,
    "\n",
    (line) => {
      applyOpenAiSseLine(line.trim(), acc, callbacks);
      return false;
    },
    () => {
      throw new Error("OpenAI-compatible SSE line exceeded maximum buffer size");
    },
  );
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
