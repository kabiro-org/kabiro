import { excerptBytes } from "./forge-http";

// Native logs stay in Forgejo. Keep a bounded, sanitized hint with its original
// byte cursor so correction can read the failure, not page through passing output.
export function sanitizeVerificationOutput(text: string, credential: string) {
  return (
    (credential ? text.replaceAll(credential, "<REDACTED>") : text)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip native ANSI output.
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(
        /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
        "<REDACTED PRIVATE KEY>",
      )
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1<REDACTED>@")
      .replace(/\b(Bearer|Basic)\s+[a-z0-9+/_.=-]+/gi, "$1 <REDACTED>")
      .replace(
        /((?:["']?[\w.-]*(?:token|password|secret|api[_-]?key|credential)[\w.-]*["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
        "$1<REDACTED>",
      )
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Preserve tabs and newlines only.
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
  );
}

function failurePriority(line: string) {
  const content = line.replace(/^\d{4}-\d\d-\d\dT\S+\s+/, "").trimStart();
  if (/^(?:[✔✓]|PASS\b)/.test(content)) return 0;
  // Passing negative cases can log expected application errors. Prefer actual
  // assertion/compiler failures, then test-runner failures, over those messages.
  if (/\bAssertionError\b|\bassertion failed\b|\berror TS\d+\b/i.test(content)) return 3;
  if (/^(?:[✖×]|FAIL(?:ED)?\b|not ok\b|--- FAIL:)/i.test(content)) return 2;
  return /\b(?:\w*Error|Exception)\b|\berror:|^(?:fatal|panic):|\bexit (?:status|code)\s*:?\s*[1-9]\d*/i.test(
    content,
  )
    ? 1
    : 0;
}

type DiagnosticStreamState = {
  pending: Buffer;
  lineBytes: number;
  lineStart: number;
  total: number;
  oversized: boolean;
  privateKey: boolean;
  short: string | null;
  tail: string;
  recent: { offset: number; text: string }[];
  selection: { priority: number; offset: number; text: string; remaining: number } | null;
};

function flushDiagnosticLine(
  state: DiagnosticStreamState,
  credential: string,
  newline: boolean,
): void {
  let raw = state.oversized ? "[Overlong native log line omitted]" : state.pending.toString("utf8");
  const begin = /-----BEGIN [^-]*PRIVATE KEY-----/.test(raw);
  const end = /-----END [^-]*PRIVATE KEY-----/.test(raw);
  if (state.privateKey || begin) {
    state.privateKey = !end;
    raw = "<REDACTED PRIVATE KEY>";
  }
  const text = `${excerptBytes(sanitizeVerificationOutput(raw, credential), 1600)}\n`;
  if (state.short !== null) {
    state.short += text;
    if (Buffer.byteLength(state.short) > 2000) state.short = null;
  }
  state.tail = Buffer.from(state.tail + text)
    .subarray(-600)
    .toString("utf8");
  const priority = failurePriority(text);
  if (priority > (state.selection?.priority ?? 0)) {
    state.selection = {
      priority,
      offset: state.recent[0]?.offset ?? state.lineStart,
      text: state.recent.map((item) => item.text).join("") + text,
      remaining: 12,
    };
  } else if (state.selection && state.selection.remaining > 0) {
    state.selection.text = excerptBytes(state.selection.text + text, 1500);
    state.selection.remaining--;
  }
  state.recent.push({ offset: state.lineStart, text: excerptBytes(text, 400) });
  if (state.recent.length > 3) state.recent.shift();
  state.lineStart += state.lineBytes + (newline ? 1 : 0);
  state.pending = Buffer.alloc(0);
  state.lineBytes = 0;
  state.oversized = false;
}

function consumeDiagnosticChunk(
  state: DiagnosticStreamState,
  bytes: Buffer,
  credential: string,
): void {
  state.total += bytes.length;
  for (let start = 0; start < bytes.length; ) {
    const boundary = bytes.indexOf(10, start);
    const end = boundary < 0 ? bytes.length : boundary;
    const part = bytes.subarray(start, end);
    state.lineBytes += part.length;
    if (state.lineBytes > 16 * 1024) {
      state.oversized = true;
      state.pending = Buffer.alloc(0);
    } else if (!state.oversized) {
      state.pending = Buffer.concat([state.pending, part]);
    }
    if (boundary < 0) break;
    flushDiagnosticLine(state, credential, true);
    start = boundary + 1;
  }
}

export async function readVerificationDiagnostic(response: Response, credential: string) {
  const range = response.headers.get("content-range")?.match(/^bytes 0-(\d+)\/(\d+)$/);
  if (response.status === 206 && (!range || Number(range[1]) + 1 !== Number(range[2]))) {
    await response.body?.cancel();
    throw new Error("Failed step log is not a complete native stream");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Failed step output is unavailable");
  const state: DiagnosticStreamState = {
    pending: Buffer.alloc(0),
    lineBytes: 0,
    lineStart: 0,
    total: 0,
    oversized: false,
    privateKey: false,
    short: "",
    tail: "",
    recent: [],
    selection: null,
  };
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      consumeDiagnosticChunk(state, Buffer.from(chunk.value), credential);
    }
    if (state.lineBytes) flushDiagnosticLine(state, credential, false);
    if (!state.total || (range && state.total !== Number(range[2])))
      throw new Error("Failed step log stream was empty or incomplete");
    if (state.short !== null) return state.short;
    if (state.selection)
      return `[Failure-looking output near native byte ${state.selection.offset}; read this offset for full context]\n${excerptBytes(state.selection.text, 1500)}\n[End of failed step output]\n${state.tail}`;
    return `[No failure marker found in ${state.total} native bytes; read the step log for context]\n[End of failed step output]\n${state.tail}`;
  } finally {
    await reader.cancel().catch(() => {});
  }
}
