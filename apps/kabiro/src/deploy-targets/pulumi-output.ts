import {
  type DeployPlanAction,
  type DeployPlanDiff,
  type DeployPlanResource,
  deployPlanDiffSchema,
  summarizeDeployPlan,
} from "#domain/project/deploy-targets";
import {
  JSON_BEGIN,
  JSON_END,
  MAX_LOG_BYTES,
  OUTPUTS_BEGIN,
  OUTPUTS_END,
  REFRESH_BEGIN,
  REFRESH_END,
} from "./pulumi-types";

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

function parseRefreshSummary(refreshRaw: string | null): {
  refreshed: boolean;
  driftDetected: boolean;
} {
  if (!refreshRaw) return { refreshed: false, driftDetected: false };
  try {
    const parsedRefresh = JSON.parse(refreshRaw) as {
      changeSummary?: Record<string, number>;
      steps?: Array<{ op?: string }>;
    };
    const cs = parsedRefresh.changeSummary ?? {};
    const driftFromSummary =
      (cs["update"] ?? 0) > 0 || (cs["delete"] ?? 0) > 0 || (cs["replace"] ?? 0) > 0;
    const driftFromSteps =
      !driftFromSummary &&
      Array.isArray(parsedRefresh.steps) &&
      parsedRefresh.steps.some((s) => normalizePulumiOp(s.op) !== "same");
    return { refreshed: true, driftDetected: driftFromSummary || driftFromSteps };
  } catch {
    return { refreshed: false, driftDetected: false };
  }
}

type RawPlanStep = {
  op?: string;
  urn?: string;
  type?: string;
  newState?: { type?: string };
  oldState?: { type?: string };
  diffReasons?: string[];
};

function parsePlanJson(planRaw: string): { steps: RawPlanStep[]; parsed: boolean } {
  if (!planRaw) return { steps: [], parsed: false };
  const jsonStart = planRaw.indexOf("{");
  const jsonEnd = planRaw.lastIndexOf("}");
  if (jsonStart === -1 || jsonEnd <= jsonStart) return { steps: [], parsed: false };
  try {
    const obj = JSON.parse(planRaw.slice(jsonStart, jsonEnd + 1)) as { steps?: RawPlanStep[] };
    return { steps: obj.steps ?? [], parsed: true };
  } catch {
    return { steps: [], parsed: false };
  }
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
        `pulumi config set ${JSON.stringify(entry.key)} "$${entry.envVar}" --non-interactive >/dev/null`,
    ),
    ...(input.secretConfigEntries ?? []).map(
      (entry) =>
        `printf '%s' "$${entry.envVar}" | pulumi config set --secret ${JSON.stringify(entry.key)} --non-interactive >/dev/null`,
    ),
  ];

  return [
    "set -euo pipefail",
    'WORKDIR="/tmp/kabiro-repo"',
    'rm -rf "$WORKDIR" && mkdir -p "$WORKDIR"',
    'git init -q "$WORKDIR"',
    'git -C "$WORKDIR" remote add origin "$KABIRO_REPO_CLONE_URL"',
    `git -C "$WORKDIR" fetch --depth 1 -q origin ${JSON.stringify(input.commitSha)}`,
    'git -C "$WORKDIR" checkout -q --detach FETCH_HEAD',
    `cd "$WORKDIR"/${JSON.stringify(input.workingDir)}`,
    'if [ -f "package.json" ]; then',
    "  if command -v bun >/dev/null 2>&1; then bun install --no-progress >/dev/null; else npm ci --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund >/dev/null; fi",
    "fi",
    'case "$PULUMI_BACKEND_URL" in file://*) mkdir -p "' +
      "$" +
      '{PULUMI_BACKEND_URL#file://}" ;; esac',
    'pulumi login "$PULUMI_BACKEND_URL" >/dev/null',
    `pulumi stack select ${JSON.stringify(input.stackName)} --create --non-interactive >/dev/null`,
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
