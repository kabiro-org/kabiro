import { monitoringDigest } from "#domain/digests";

export { monitoringDigest };

export type MonitoringSignal = {
  fingerprint: string;
  title: string;
  reference: string | null;
  context: string;
  ignored: boolean;
};

type ObjectValue = Record<string, unknown>;
type Bags = Record<string, ObjectValue>;

const obj = (v: unknown): ObjectValue =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as ObjectValue) : {};

const privateField =
  /(?:password|secret|token|authorization|credential|cookie|api.?key|private.?key)|^(?:headers|request|user|users|email|ip_address|session|env|callback|projectId|userId|connectionId|policyId)$/i;
const transientField =
  /^(?:timestamp|time|date|first_seen|last_seen|firstSeen|lastSeen|count|event_id|eventId|occurred_at|received_at)$/i;

const PATHS = {
  title:
    "issue.title event.title event.message input.title input.event_title input.alert_title annotations.summary essentials.alertRule labels.alertname input.AlarmName input.message input.text input.subject input.task".split(
      " ",
    ),
  state:
    "input.status input.state input.action input.alert_transition essentials.monitorCondition input.NewStateValue group.status".split(
      " ",
    ),
  summary:
    "issue.culprit input.message input.text input.description input.event_msg event.message essentials.description annotations.description input.AlarmDescription input.NewStateReason".split(
      " ",
    ),
  explicit:
    "input.fingerprint input.dedup_key input.aggregation_key input.aggreg_key input.agg_key input.alert_id issue.id event.issue_id event.groupID input.issue_id input.AlarmArn input.id".split(
      " ",
    ),
  reference:
    "issue.web_url issue.permalink issue.url event.web_url event.url input.url input.link input.generatorURL essentials.investigationLink".split(
      " ",
    ),
};

function pickText(bags: Bags, paths: readonly string[]): string {
  for (const path of paths) {
    const [bag, key] = path.split(".") as [string, string];
    const v = bags[bag]?.[key];
    if ((typeof v === "string" || typeof v === "number") && String(v).trim()) {
      return String(v).trim();
    }
  }
  return "";
}

function pickReference(bags: Bags): string | null {
  for (const path of PATHS.reference) {
    const [bag, key] = path.split(".") as [string, string];
    const v = bags[bag]?.[key];
    if (typeof v !== "string" || v.length > 2_000) continue;
    const url = URL.parse(v);
    if (url?.protocol !== "https:" || url.username || url.password) continue;
    url.search = url.hash = "";
    return url.href;
  }
  return null;
}

function compact(value: unknown, depth = 0): unknown {
  if (depth > 7) return "[depth limit]";
  if (typeof value === "string") {
    const url = /^https?:\/\//i.test(value) ? URL.parse(value) : null;
    if (url) {
      url.username = url.password = url.search = url.hash = "";
      return url.href.slice(0, 2_000);
    }
    return value.slice(0, 2_000);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => compact(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([k, item]) =>
            (!privateField.test(k) ||
              (k.toLowerCase() === "request" && typeof item === "string")) &&
            !transientField.test(k),
        )
        .slice(0, 50)
        .map(([k, item]) => [k.slice(0, 100), compact(item, depth + 1)]),
    );
  }
  return null;
}

function signal(input: ObjectValue, group: ObjectValue): MonitoringSignal {
  const data = obj(input["data"]);
  const event = obj(data["event"]);
  const issue = obj(data["issue"]);
  const essentials = obj(data["essentials"]);
  const labels = obj(input["labels"]);
  const annotations = obj(input["annotations"]);
  const bags: Bags = { input, data, event, issue, essentials, labels, annotations, group };

  const title = pickText(bags, PATHS.title).slice(0, 300);
  const state = pickText(bags, PATHS.state)
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const context = compact({
    summary: pickText(bags, PATHS.summary),
    issue,
    identity: {
      issue: issue["id"] ?? event["issue_id"] ?? event["groupID"] ?? input["issue_id"],
      alert: input["alert_id"],
      aggregationKey: input["aggregation_key"] ?? input["aggreg_key"] ?? input["agg_key"],
      dedupKey: input["dedup_key"] ?? input["fingerprint"],
      scope: input["alert_scope"],
      alarmArn: input["AlarmArn"],
    },
    exception: event["exception"] ?? input["exception"],
    stacktrace: event["stacktrace"] ?? input["stacktrace"] ?? input["stack"],
    error: input["error"],
    context: input["context"],
    details: input["details"],
    service: input["service"],
    alertContext: data["alertContext"],
    customProperties: data["customProperties"],
    essentials,
    labels,
    annotations,
    payload: compact(input),
  });

  const explicit = pickText(bags, PATHS.explicit);
  const azureIdentity = essentials["alertRule"]
    ? {
        rule: essentials["alertRule"],
        service: essentials["monitoringService"],
        targets: Array.isArray(essentials["alertTargetIDs"])
          ? [...essentials["alertTargetIDs"]].sort()
          : [],
      }
    : null;
  const fingerprint = monitoringDigest(
    explicit
      ? { explicit, scope: pickText(bags, ["input.alert_scope"]) }
      : (azureIdentity ?? {
          title,
          labels: compact(labels),
          stack: compact(event["exception"] ?? input["stacktrace"] ?? input["stack"]),
          ...(!issue["id"] &&
          !event["exception"] &&
          !input["stacktrace"] &&
          !input["stack"] &&
          !essentials["alertRule"]
            ? { content: context }
            : {}),
        }),
  );
  const encoded = JSON.stringify(context);
  return {
    fingerprint,
    title: title || "Incoming request",
    reference: pickReference(bags),
    context: encoded.length <= 16_000 ? encoded : `${encoded.slice(0, 15_980)} [truncated]`,
    ignored: /^(?:resolved|resolve|closed|recovered|recovery|ok|no_data)$/.test(state),
  };
}

export function monitoringSignals(value: unknown): MonitoringSignal[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Send a JSON object containing the incoming request");
  }
  let input = obj(value);
  if (input["Type"] === "SubscriptionConfirmation" || input["Type"] === "UnsubscribeConfirmation") {
    return [];
  }
  if (input["Type"] === "Notification" && typeof input["Message"] === "string") {
    try {
      const msg: unknown = JSON.parse(input["Message"]);
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) throw new Error("Invalid");
      input = obj(msg);
    } catch {
      throw new Error("The notification must contain a JSON alert object");
    }
  }
  if (Array.isArray(input["alerts"])) {
    if (input["alerts"].length > 20) throw new Error("Send at most 20 alerts per webhook request");
    return input["alerts"].map((alert) => {
      if (!alert || typeof alert !== "object" || Array.isArray(alert)) {
        throw new Error("Each alert must be a JSON object");
      }
      return signal(obj(alert), input);
    });
  }
  return [signal(input, {})];
}
