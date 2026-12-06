import { monitoringDigest } from "./payload";

export type RawRecord = Record<string, unknown>;

export type ParsedSpan = {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  durationMs: number;
  error: boolean;
  errorMessage: string | null;
  attrs: Record<string, unknown>;
  resourceAttrs: Record<string, unknown>;
  events: RawRecord[];
  isGenAi: boolean;
};

export function asRecord(value: unknown): RawRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RawRecord)
    : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function unwrapAnyValue(value: unknown): unknown {
  const rec = asRecord(value);
  if (!rec) return value;
  if (typeof rec["stringValue"] === "string") return rec["stringValue"];
  if (typeof rec["boolValue"] === "boolean") return rec["boolValue"];
  if (typeof rec["intValue"] === "number" || typeof rec["intValue"] === "string") {
    const num = Number(rec["intValue"]);
    return Number.isFinite(num) ? num : String(rec["intValue"]);
  }
  if (typeof rec["doubleValue"] === "number") return rec["doubleValue"];
  const arr = asRecord(rec["arrayValue"]);
  if (arr && Array.isArray(arr["values"])) {
    return arr["values"].map(unwrapAnyValue);
  }
  const kv = asRecord(rec["kvlistValue"]);
  if (kv && Array.isArray(kv["values"])) {
    return attributesMap(kv["values"]);
  }
  return undefined;
}

export function attributesMap(entries: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const item of asArray(entries)) {
    const rec = asRecord(item);
    if (!rec || typeof rec["key"] !== "string") continue;
    const unwrapped = unwrapAnyValue(rec["value"]);
    if (unwrapped !== undefined) out[rec["key"]] = unwrapped;
  }
  return out;
}

export function firstString(attrs: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

export function firstNumber(attrs: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

/**
 * Redacts obvious PII & secrets (emails, IBANs, bearer/API tokens, URL query strings)
 * before persisting opted-in OpenTelemetry payloads.
 */
export function redactOtelText(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted-token]")
    .replace(/\b(?:sk|pk|ghp|gho|xoxb|xoxp|api)[_-][A-Za-z0-9_-]{12,}\b/g, "[redacted-key]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]")
    .replace(/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,6}(?:\s?[A-Z0-9]{1,4})?\b/g, "[redacted-iban]")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]+/gi, "$1?[redacted-query]");
}

function spanDurationMs(span: RawRecord): number {
  const startNs = Number(span["startTimeUnixNano"] ?? 0);
  const endNs = Number(span["endTimeUnixNano"] ?? 0);
  if (Number.isFinite(startNs) && Number.isFinite(endNs) && endNs >= startNs && startNs > 0) {
    return Math.min(3_600_000, Math.max(0, Math.round((endNs - startNs) / 1_000_000)));
  }
  return 0;
}

function isErrorStatus(span: RawRecord): boolean {
  const status = asRecord(span["status"]);
  const code = status?.["code"];
  return code === 2 || code === "STATUS_CODE_ERROR" || code === "ERROR";
}

function spanErrorMessage(span: RawRecord, events: RawRecord[]): string | null {
  const status = asRecord(span["status"]);
  if (typeof status?.["message"] === "string" && status["message"].trim()) {
    return redactOtelText(status["message"].trim()).slice(0, 600);
  }
  for (const ev of events) {
    if (ev["name"] === "exception") {
      const evAttrs = attributesMap(ev["attributes"]);
      const msg = firstString(evAttrs, "exception.message", "exception.type");
      if (msg) return redactOtelText(msg).slice(0, 600);
    }
  }
  return null;
}

function isGenAiSpan(attrs: Record<string, unknown>): boolean {
  return Object.keys(attrs).some(
    (key) =>
      key.startsWith("gen_ai.") ||
      key.startsWith("llm.") ||
      key.startsWith("mastra.") ||
      key.startsWith("openinference."),
  );
}

function parseSingleSpan(span: RawRecord, resourceAttrs: Record<string, unknown>): ParsedSpan {
  const attrs = attributesMap(span["attributes"]);
  const events = asArray(span["events"])
    .map(asRecord)
    .filter((e): e is RawRecord => e !== null);
  const traceId =
    typeof span["traceId"] === "string" && span["traceId"].trim()
      ? span["traceId"].trim().slice(0, 64)
      : monitoringDigest([span["name"], span["startTimeUnixNano"]]).slice(0, 32);
  const spanId =
    typeof span["spanId"] === "string" && span["spanId"].trim()
      ? span["spanId"].trim().slice(0, 32)
      : crypto.randomUUID().slice(0, 16);
  const parentSpanId = typeof span["parentSpanId"] === "string" ? span["parentSpanId"].trim() : "";
  const name =
    typeof span["name"] === "string" && span["name"].trim()
      ? span["name"].trim().slice(0, 200)
      : "otel.span";
  const errMsg = spanErrorMessage(span, events);
  const error = isErrorStatus(span) || events.some((e) => e["name"] === "exception");

  return {
    traceId,
    spanId,
    parentSpanId,
    name,
    durationMs: spanDurationMs(span),
    error,
    errorMessage: errMsg,
    attrs,
    resourceAttrs,
    events,
    isGenAi: isGenAiSpan(attrs),
  };
}

export function extractSpansByTrace(payload: unknown): Map<string, ParsedSpan[]> {
  const root = asRecord(payload);
  if (!root || !Array.isArray(root["resourceSpans"])) {
    throw new Error("Send an OpenTelemetry OTLP/HTTP JSON payload with resourceSpans");
  }

  const byTrace = new Map<string, ParsedSpan[]>();
  for (const rsItem of root["resourceSpans"].slice(0, 40)) {
    const rs = asRecord(rsItem);
    if (!rs) continue;
    const resource = asRecord(rs["resource"]);
    const resourceAttrs = attributesMap(resource?.["attributes"]);

    for (const ssItem of asArray(rs["scopeSpans"]).slice(0, 40)) {
      const ss = asRecord(ssItem);
      if (!ss) continue;
      for (const spanItem of asArray(ss["spans"]).slice(0, 200)) {
        const span = asRecord(spanItem);
        if (!span) continue;
        const parsed = parseSingleSpan(span, resourceAttrs);
        const list = byTrace.get(parsed.traceId);
        if (list) list.push(parsed);
        else byTrace.set(parsed.traceId, [parsed]);
      }
    }
  }
  return byTrace;
}

export function extractEventContent(
  spans: readonly ParsedSpan[],
  ...eventNames: string[]
): string | null {
  for (const span of spans) {
    for (const ev of span.events) {
      if (typeof ev["name"] !== "string" || !eventNames.includes(ev["name"])) continue;
      const attrs = attributesMap(ev["attributes"]);
      const content = firstString(
        attrs,
        "content",
        "gen_ai.prompt",
        "gen_ai.completion",
        "message",
      );
      if (content) return content;
    }
  }
  return null;
}
