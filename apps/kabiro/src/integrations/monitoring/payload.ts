import { monitoringDigest } from "#domain/digests";

export { monitoringDigest };

export type MonitoringSignal = {
  fingerprint: string;
  title: string;
  reference: string | null;
  context: string;
  ignored: boolean;
};

type JsonRec = Record<string, unknown>;

const asObj = (v: unknown): JsonRec =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as JsonRec) : {};

const PRIVATE_KEY =
  /(?:password|secret|token|authorization|credential|cookie|api.?key|private.?key)|^(?:headers|request|user|users|email|ip_address|session|env|callback|projectId|userId|connectionId|policyId)$/i;
const TRANSIENT_KEY =
  /^(?:timestamp|time|date|first_seen|last_seen|firstSeen|lastSeen|count|event_id|eventId|occurred_at|received_at)$/i;

const pickStr = (obj: JsonRec, keys: readonly string[]): string => {
  for (const key of keys) {
    const v = obj[key];
    if ((typeof v === "string" || typeof v === "number") && String(v).trim()) {
      return String(v).trim();
    }
  }
  return "";
};

export function redactSensitiveText(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted-token]")
    .replace(/\b(?:sk|pk|ghp|gho|xoxb|xoxp|api)[_-][A-Za-z0-9_-]{12,}\b/g, "[redacted-key]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]+/gi, "$1?[redacted-query]");
}

function compact(value: unknown, depth = 0): unknown {
  if (depth > 7) return "[depth limit]";
  if (typeof value === "string") {
    const url = /^https?:\/\//i.test(value) ? URL.parse(value) : null;
    if (url) {
      url.username = url.password = url.search = url.hash = "";
      return url.href.slice(0, 2_000);
    }
    return redactSensitiveText(value).slice(0, 2_000);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => compact(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([k, item]) =>
            (!PRIVATE_KEY.test(k) || (k.toLowerCase() === "request" && typeof item === "string")) &&
            !TRANSIENT_KEY.test(k),
        )
        .slice(0, 50)
        .map(([k, item]) => [k.slice(0, 100), compact(item, depth + 1)]),
    );
  }
  return null;
}

function normalizeSignal(item: JsonRec): MonitoringSignal {
  const title = (
    pickStr(item, ["title", "summary", "message", "subject", "name", "alertname", "task"]) ||
    "Incoming request"
  ).slice(0, 300);
  const state = pickStr(item, ["status", "state", "action"])
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const rawRef = pickStr(item, ["url", "link", "web_url", "permalink"]);
  const refUrl = rawRef && rawRef.length <= 2_000 ? URL.parse(rawRef) : null;
  const reference =
    refUrl?.protocol === "https:" && !refUrl.username && !refUrl.password
      ? Object.assign(refUrl, { search: "", hash: "" }).href
      : null;
  const cleaned = compact(item);
  const explicit = pickStr(item, ["fingerprint", "dedup_key", "id"]);
  const encoded = JSON.stringify({
    summary: pickStr(item, ["description", "message", "summary", "text"]),
    context: compact(item["context"]),
    payload: cleaned,
  });
  return {
    fingerprint: monitoringDigest(explicit ? { explicit } : { title, payload: cleaned }),
    title,
    reference,
    context: encoded.length <= 16_000 ? encoded : `${encoded.slice(0, 15_980)} [truncated]`,
    ignored: /^(?:resolved|resolve|closed|recovered|recovery|ok|no_data)$/.test(state),
  };
}

export function monitoringSignals(value: unknown): MonitoringSignal[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Send a JSON object containing the incoming request");
  }
  const input = asObj(value);
  if (Array.isArray(input["alerts"])) {
    if (input["alerts"].length > 20) throw new Error("Send at most 20 alerts per webhook request");
    return input["alerts"].map((alert) => {
      if (!alert || typeof alert !== "object" || Array.isArray(alert)) {
        throw new Error("Each alert must be a JSON object");
      }
      return normalizeSignal(asObj(alert));
    });
  }
  return [normalizeSignal(input)];
}
