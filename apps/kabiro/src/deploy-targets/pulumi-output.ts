import {
  type DeployPlanAction,
  type DeployPlanDiff,
  type DeployPlanResource,
  deployPlanDiffSchema,
  summarizeDeployPlan,
} from "#domain/project/deploy-targets";

const MAX_LOG_BYTES = 16_384;
const JSON_BEGIN = "__KABIRO_PULUMI_JSON_BEGIN__";
const JSON_END = "__KABIRO_PULUMI_JSON_END__";
const OUTPUTS_BEGIN = "__KABIRO_PULUMI_OUTPUTS_BEGIN__";
const OUTPUTS_END = "__KABIRO_PULUMI_OUTPUTS_END__";
const REFRESH_BEGIN = "__KABIRO_PULUMI_REFRESH_BEGIN__";
const REFRESH_END = "__KABIRO_PULUMI_REFRESH_END__";

/**
 * Strips all known credentials, bearer tokens, and URL-embedded passwords from
 * runner logs and bounds output to MAX_LOG_BYTES (retaining the diagnostic tail).
 */
export function scrubRunnerLogs(raw: string, secrets: readonly string[]): string {
  let clean = raw
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, "https://[redacted]@")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]");

  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length < 4) continue;
    clean = clean.split(trimmed).join("[redacted]");
  }

  if (clean.length > MAX_LOG_BYTES) {
    return `…[truncated]\n${clean.slice(clean.length - MAX_LOG_BYTES)}`;
  }
  return clean.trim();
}

function normalizePulumiOp(op: unknown): DeployPlanAction {
  const raw = typeof op === "string" ? op.toLowerCase() : "";
  if (raw === "create" || raw === "create-replacement") return "create";
  if (raw === "update" || raw === "refresh") return "update";
  if (raw === "replace") return "replace";
  if (raw === "delete" || raw === "delete-replaced") return "delete";
  return "same";
}

function resourceNameFromUrn(urn: string): string {
  const parts = urn.split("::");
  return parts[parts.length - 1] || urn;
}

function resourceTypeFromUrn(urn: string): string | null {
  const parts = urn.split("::");
  return parts[2] || null;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function extractUrlsFromOutputs(outputs: Record<string, string>): string[] {
  const urls = new Set<string>();
  for (const [key, val] of Object.entries(outputs)) {
    const trimmed = val.trim();
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      urls.add(trimmed);
      continue;
    }
    if (/url|endpoint|host/i.test(key) && trimmed.startsWith("[")) {
      for (const item of parseJsonStringArray(trimmed)) {
        if (/^https?:\/\/\S+$/i.test(item.trim())) urls.add(item.trim());
      }
    }
  }
  return [...urls];
}

function extractMarkedSection(text: string, beginMarker: string, endMarker: string): string | null {
  const start = text.indexOf(beginMarker);
  if (start === -1) return null;
  const contentStart = start + beginMarker.length;
  const end = text.indexOf(endMarker, contentStart);
  if (end === -1) return null;
  return text.slice(contentStart, end).trim();
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function findBalancedJsonEnd(raw: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}" && --depth === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Extracts all balanced top-level JSON objects from mixed CLI stdout
 * (e.g. `pulumi up --yes --json`, which emits a pretty-printed preview JSON
 * block followed by NDJSON engine events).
 */
function extractTopLevelJsonObjects(raw: string): Array<Record<string, unknown>> {
  const objects: Array<Record<string, unknown>> = [];
  let cursor = raw.indexOf("{");
  while (cursor !== -1) {
    const end = findBalancedJsonEnd(raw, cursor);
    if (end === -1) break;
    const parsed = tryParseJsonObject(raw.slice(cursor, end + 1));
    if (parsed) objects.push(parsed);
    cursor = raw.indexOf("{", end + 1);
  }
  return objects;
}

function parseRefreshSummary(refreshRaw: string | null): {
  refreshed: boolean;
  driftDetected: boolean;
} {
  if (!refreshRaw) return { refreshed: false, driftDetected: false };
  const parsedRefresh = extractTopLevelJsonObjects(refreshRaw)[0] as
    | { changeSummary?: Record<string, number>; steps?: Array<{ op?: string }> }
    | undefined;
  if (!parsedRefresh) return { refreshed: false, driftDetected: false };
  const cs = parsedRefresh.changeSummary ?? {};
  const driftFromSummary =
    (cs["update"] ?? 0) > 0 || (cs["delete"] ?? 0) > 0 || (cs["replace"] ?? 0) > 0;
  const driftFromSteps =
    !driftFromSummary &&
    Array.isArray(parsedRefresh.steps) &&
    parsedRefresh.steps.some((s) => normalizePulumiOp(s.op) !== "same");
  return { refreshed: true, driftDetected: driftFromSummary || driftFromSteps };
}

type RawPlanStep = {
  op?: string;
  urn?: string;
  type?: string;
  newState?: { type?: string };
  oldState?: { type?: string };
  diffReasons?: string[];
};

function stepFromEngineEvent(obj: Record<string, unknown>): RawPlanStep | null {
  const event = (obj["resOutputsEvent"] ?? obj["resourcePreEvent"]) as
    | {
        metadata?: {
          op?: string;
          urn?: string;
          type?: string;
          detailedDiff?: Record<string, unknown>;
        };
      }
    | undefined;
  const meta = event?.metadata;
  if (!meta?.urn) return null;
  const diffKeys =
    meta.detailedDiff && typeof meta.detailedDiff === "object"
      ? Object.keys(meta.detailedDiff)
      : [];
  return {
    ...(meta.op ? { op: meta.op } : {}),
    urn: meta.urn,
    ...(meta.type ? { type: meta.type } : {}),
    ...(diffKeys.length > 0 ? { diffReasons: diffKeys } : {}),
  };
}

function parsePlanJson(planRaw: string): { steps: RawPlanStep[]; parsed: boolean } {
  if (!planRaw) return { steps: [], parsed: false };
  const objects = extractTopLevelJsonObjects(planRaw);
  if (objects.length === 0) return { steps: [], parsed: false };

  for (const obj of objects) {
    if (Array.isArray(obj["steps"])) {
      return { steps: obj["steps"] as RawPlanStep[], parsed: true };
    }
  }

  const eventSteps = new Map<string, RawPlanStep>();
  for (const obj of objects) {
    const step = stepFromEngineEvent(obj);
    if (step?.urn) eventSteps.set(step.urn, step);
  }
  return { steps: [...eventSteps.values()], parsed: true };
}

function parseStackOutputs(
  outputsRaw: string | null,
  fallbackOutputs?: Record<string, string>,
): Record<string, string> {
  const outputs: Record<string, string> = { ...(fallbackOutputs ?? {}) };
  if (!outputsRaw) return outputs;
  try {
    const parsedOutputs = JSON.parse(outputsRaw) as Record<string, unknown>;
    for (const [k, v] of Object.entries(parsedOutputs)) {
      if (typeof v === "string") outputs[k] = v;
      else if (typeof v === "number" || typeof v === "boolean") outputs[k] = String(v);
      else if (v !== null && v !== undefined) outputs[k] = JSON.stringify(v);
    }
  } catch {
    return outputs;
  }
  return outputs;
}

/**
 * Parses Pulumi CLI JSON output (`pulumi preview --refresh --json` / `pulumi up --refresh --json` +
 * optional refresh section + `pulumi stack output --json`) into Kabiro's DeployPlanDiff contract.
 */
export function parsePulumiExecutionOutput(input: {
  rawLogs: string;
  fallbackOutputs?: Record<string, string>;
}): { plan: DeployPlanDiff; liveUrls: string[] } {
  const refreshRaw = extractMarkedSection(input.rawLogs, REFRESH_BEGIN, REFRESH_END);
  const planRaw = extractMarkedSection(input.rawLogs, JSON_BEGIN, JSON_END) ?? input.rawLogs.trim();
  const outputsRaw = extractMarkedSection(input.rawLogs, OUTPUTS_BEGIN, OUTPUTS_END);

  let { refreshed, driftDetected } = parseRefreshSummary(refreshRaw);
  const planResult = parsePlanJson(planRaw);
  if (planResult.parsed && !refreshRaw) refreshed = true;

  const resources: DeployPlanResource[] = [];
  for (const step of planResult.steps) {
    const urn = typeof step.urn === "string" ? step.urn : "";
    const type =
      step.type ??
      step.newState?.type ??
      step.oldState?.type ??
      resourceTypeFromUrn(urn) ??
      "pulumi:Resource";
    if (!urn || type === "pulumi:pulumi:Stack") continue;
    const action = normalizePulumiOp(step.op);
    if (step.op === "refresh" && action !== "same") driftDetected = true;
    resources.push({
      urn: urn.slice(0, 300),
      type: type.slice(0, 160),
      name: resourceNameFromUrn(urn).slice(0, 120),
      action,
      ...(Array.isArray(step.diffReasons) && step.diffReasons.length > 0
        ? { detail: `Changed: ${step.diffReasons.slice(0, 6).join(", ")}` }
        : {}),
    });
  }

  const outputs = parseStackOutputs(outputsRaw, input.fallbackOutputs);
  const liveUrls = extractUrlsFromOutputs(outputs);
  const plan = deployPlanDiffSchema.parse({
    engine: "pulumi",
    refreshed,
    driftDetected,
    resources: resources.slice(0, 200),
    summary: summarizeDeployPlan(resources),
    outputs,
    urls: liveUrls,
  });

  return { plan, liveUrls };
}

/**
 * Escapes a string as a single POSIX shell argument using single quotes,
 * preventing variable expansion, command substitution, and word splitting.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildRunnerShellScript(input: {
  mode: "plan" | "apply";
  commitSha: string;
  workingDir: string;
  stackName: string;
  stackConfigEntries?: ReadonlyArray<{ key: string; envVar: string }>;
  secretConfigEntries?: ReadonlyArray<{ key: string; envVar: string }>;
}): string {
  // Never run mutating `pulumi refresh --yes` during read-only preview (`plan`)!
  const actionCmd =
    input.mode === "plan"
      ? "pulumi preview --refresh --json --non-interactive --suppress-outputs"
      : "pulumi up --yes --refresh --json --non-interactive --suppress-outputs";

  const configLines: string[] = [
    ...(input.stackConfigEntries ?? []).map(
      (entry) =>
        `pulumi config set ${shellQuote(entry.key)} "$${entry.envVar}" --non-interactive >/dev/null`,
    ),
    ...(input.secretConfigEntries ?? []).map(
      (entry) =>
        `printf '%s' "$${entry.envVar}" | pulumi config set --secret ${shellQuote(entry.key)} --non-interactive >/dev/null`,
    ),
  ];

  return [
    "set -euo pipefail",
    `WORKDIR="\${KABIRO_PULUMI_WORKDIR:-/tmp/kabiro-repo}"`,
    'rm -rf "$WORKDIR" && mkdir -p "$WORKDIR"',
    'git init -q "$WORKDIR"',
    'git -C "$WORKDIR" remote add origin "$KABIRO_REPO_CLONE_URL"',
    `git -C "$WORKDIR" fetch --depth 1 -q origin ${shellQuote(input.commitSha)}`,
    'git -C "$WORKDIR" checkout -q --detach FETCH_HEAD',
    `cd "$WORKDIR"/${shellQuote(input.workingDir)}`,
    'if [ -f "package.json" ]; then',
    "  if command -v bun >/dev/null 2>&1; then bun install --no-progress >/dev/null; else npm ci --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund >/dev/null; fi",
    "fi",
    'case "$PULUMI_BACKEND_URL" in file://*) mkdir -p "' +
      "$" +
      '{PULUMI_BACKEND_URL#file://}" ;; esac',
    'pulumi login "$PULUMI_BACKEND_URL" >/dev/null',
    `pulumi stack select ${shellQuote(input.stackName)} --create --non-interactive >/dev/null`,
    ...configLines,
    ...(input.mode === "plan"
      ? [
          `echo "${REFRESH_BEGIN}"`,
          "pulumi refresh --preview-only --json --non-interactive 2>/dev/null || true",
          `echo "${REFRESH_END}"`,
        ]
      : []),
    `echo "${JSON_BEGIN}"`,
    actionCmd,
    `echo "${JSON_END}"`,
    `echo "${OUTPUTS_BEGIN}"`,
    "pulumi stack output --json --non-interactive 2>/dev/null || echo '{}'",
    `echo "${OUTPUTS_END}"`,
  ].join("\n");
}
