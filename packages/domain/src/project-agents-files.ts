import { isSafeRepoRelativePath, upsertAgentsManifestEntry } from "./agents-contract";
import { slugifyAgentName } from "./project-agents";

type GeneratedFile = { path: string; content: string };

const FORBIDDEN_MASTRA_ROOT_SEGMENTS = new Set([".git", ".forgejo", ".kabiro"]);
const SAFE_MASTRA_SEGMENT = /^[a-zA-Z0-9._-]+$/;

/**
 * Validates and normalizes a repository-relative Mastra root path (e.g. `src/mastra` or
 * `apps/assistant-api/src/mastra`).
 */
export function validateMastraRoot(raw: string | undefined): string {
  if (raw === undefined) return "src/mastra";
  if (raw.includes("\0") || raw.includes("\\")) {
    throw new Error("Invalid Mastra root path: backslashes and null bytes are not allowed.");
  }
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "src/mastra";
  if (trimmed.length > 200) {
    throw new Error("Invalid Mastra root path: path exceeds 200 characters.");
  }
  const segments = trimmed.split("/");
  if (segments.length > 16) {
    throw new Error("Invalid Mastra root path: too many path segments.");
  }
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /^\.{2,}$/.test(segment)) {
      throw new Error(`Invalid Mastra root path segment: "${segment}".`);
    }
    if (!SAFE_MASTRA_SEGMENT.test(segment)) {
      throw new Error(`Invalid Mastra root path segment: "${segment}".`);
    }
    if (FORBIDDEN_MASTRA_ROOT_SEGMENTS.has(segment.toLowerCase())) {
      throw new Error(`Invalid Mastra root path: "${segment}" is a reserved directory.`);
    }
  }
  return segments.join("/");
}

function buildTelemetryFile(cleanRoot: string): GeneratedFile {
  return {
    path: `${cleanRoot}/telemetry.ts`,
    content: `/**
 * Kabiro OTLP/HTTP JSON trace reporter (scaffolded by Kabiro Agents Studio).
 * Set KABIRO_OTEL_ENDPOINT (or OTEL_EXPORTER_OTLP_ENDPOINT) to your project's
 * Signals & Delivery OTel hook URL — never hardcode the hook URL in Git.
 */
export type AgentTraceReport = {
  agentName: string;
  model?: string;
  promptVersion?: string;
  environment?: string;
  inputText: string;
  outputText?: string;
  errorMessage?: string;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  feedbackScore?: number;
};

export async function reportAgentTrace(trace: AgentTraceReport): Promise<void> {
  const raw = (process.env.KABIRO_OTEL_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "").trim().replace(/\\/+$/, "");
  if (!raw) return;
  const url = raw.endsWith("/v1/traces") ? raw : raw + "/v1/traces";
  const endNs = BigInt(Date.now()) * 1_000_000n;
  const startNs = endNs - BigInt(Math.max(1, Math.round(trace.durationMs))) * 1_000_000n;
  const attributes: Array<{ key: string; value: Record<string, string | number> }> = [
    { key: "gen_ai.agent.name", value: { stringValue: trace.agentName } },
    { key: "gen_ai.prompt.version", value: { stringValue: trace.promptVersion || "v1" } },
    { key: "gen_ai.prompt", value: { stringValue: trace.inputText.slice(0, 4000) } },
  ];
  if (trace.model) attributes.push({ key: "gen_ai.request.model", value: { stringValue: trace.model } });
  if (trace.outputText) attributes.push({ key: "gen_ai.completion", value: { stringValue: trace.outputText.slice(0, 4000) } });
  if (trace.inputTokens !== undefined) attributes.push({ key: "gen_ai.usage.input_tokens", value: { intValue: String(trace.inputTokens) } });
  if (trace.outputTokens !== undefined) attributes.push({ key: "gen_ai.usage.output_tokens", value: { intValue: String(trace.outputTokens) } });
  if (trace.feedbackScore !== undefined) attributes.push({ key: "feedback.score", value: { doubleValue: trace.feedbackScore } });
  await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: process.env.OTEL_SERVICE_NAME || trace.agentName } },
              { key: "deployment.environment.name", value: { stringValue: trace.environment || process.env.NODE_ENV || "production" } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: crypto.randomUUID().replaceAll("-", ""),
                  spanId: crypto.randomUUID().replaceAll("-", "").slice(0, 16),
                  name: "agent." + trace.agentName,
                  startTimeUnixNano: startNs.toString(),
                  endTimeUnixNano: endNs.toString(),
                  status: trace.errorMessage ? { code: 2, message: trace.errorMessage } : { code: 1 },
                  attributes,
                },
              ],
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(3_000),
  }).catch(() => undefined);
}
`,
  };
}

/**
 * Generates clean starter files for a brand-new project agent (Mastra files + non-destructive
 * `.kabiro/agents.json` registration). Never used to overwrite existing custom agent configs.
 */
export function generateStarterAgentScaffold(input: {
  mastraRoot?: string | undefined;
  name: string;
  description: string;
  instructions: string;
  model?: string | undefined;
  existingManifest?: string | undefined;
  includeTelemetry?: boolean | undefined;
  includeIndex?: boolean | undefined;
}): { slug: string; files: GeneratedFile[] } {
  const slug = slugifyAgentName(input.name);
  const cleanRoot = validateMastraRoot(input.mastraRoot);
  const agentRoot = `${cleanRoot}/agents/${slug}`;
  const model = input.model?.trim() || "openai/gpt-6.1-sol";
  const camelId =
    slug.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase()).replace(/^[^a-z]/i, "a") ||
    "agent";

  const instructionsPath = `${agentRoot}/instructions.md`;
  const knowledgeDir = `${agentRoot}/knowledge`;
  const evalsPath = `${agentRoot}/evals.json`;
  if (
    !isSafeRepoRelativePath(instructionsPath) ||
    !isSafeRepoRelativePath(knowledgeDir) ||
    !isSafeRepoRelativePath(evalsPath)
  ) {
    throw new Error("Generated agent paths failed repository safety validation.");
  }

  const configLines = [
    'import { agentConfig } from "@mastra/core/agent";',
    "",
    "export default agentConfig({",
    `  id: ${JSON.stringify(slug)},`,
    `  name: ${JSON.stringify(input.name.trim())},`,
    ...(input.description.trim()
      ? [`  description: ${JSON.stringify(input.description.trim())},`]
      : []),
    `  model: ${JSON.stringify(model)},`,
    "});",
    "",
  ];

  const files: GeneratedFile[] = [
    { path: `${agentRoot}/config.ts`, content: configLines.join("\n") },
    {
      path: instructionsPath,
      content: `${input.instructions.trim() || `You are ${input.name.trim()}.`}\n`,
    },
    { path: evalsPath, content: "[]\n" },
    {
      path: ".kabiro/agents.json",
      content: upsertAgentsManifestEntry(input.existingManifest, {
        id: slug,
        name: input.name.trim(),
        description: input.description.trim(),
        model,
        instructionsPath,
        knowledgeDir,
        evalsPath,
      }),
    },
  ];

  if (input.includeTelemetry) files.push(buildTelemetryFile(cleanRoot));
  if (input.includeIndex) {
    files.push({
      path: `${cleanRoot}/index.ts`,
      content: `import { readFileSync } from "node:fs";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import ${camelId}Config from "./agents/${slug}/config";
export { reportAgentTrace } from "./telemetry";

const ${camelId}Instructions = readFileSync(new URL("./agents/${slug}/instructions.md", import.meta.url), "utf8").trim();

export const ${camelId}Agent = new Agent({
  ...${camelId}Config,
  instructions: ${camelId}Instructions,
});

export const mastra = new Mastra({
  agents: { ${camelId}: ${camelId}Agent },
});
`,
    });
  }

  return { slug, files };
}
