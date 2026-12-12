import {
  type AgentReasoningEffort,
  hasActiveCapabilities,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilitiesInput,
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentSkill,
  safeFileSlug,
  slugifyAgentName,
} from "./project-agents";

type GeneratedFile = { path: string; content: string };

const FORBIDDEN_MASTRA_ROOT_SEGMENTS = new Set([".git", ".forgejo", ".kabiro"]);
const SAFE_MASTRA_SEGMENT = /^[a-zA-Z0-9._-]+$/;

/**
 * Validates and normalizes a repository-relative Mastra root path (e.g. `src/mastra` or
 * `apps/assistant-api/src/mastra`). Rejects traversal, empty segments, backslashes,
 * null bytes, non-safe characters, and reserved repository directories (`.git`, `.forgejo`, `.kabiro`).
 */
export function validateMastraRoot(raw: string | undefined): string {
  if (raw === undefined) return "src/mastra";
  if (raw.includes("\0") || raw.includes("\\")) {
    throw new Error("Invalid Mastra root path: backslashes and null bytes are not allowed.");
  }
  const trimmed = raw.trim();
  if (!trimmed) return "src/mastra";
  if (trimmed.length > 200) {
    throw new Error("Invalid Mastra root path: path exceeds 200 characters.");
  }
  const segments = trimmed.split("/");
  if (segments.length > 16) {
    throw new Error("Invalid Mastra root path: too many path segments.");
  }
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] ?? "";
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

function buildTelemetryFile(cleanRoot: string, promptVersion: string): GeneratedFile {
  return {
    path: `${cleanRoot}/telemetry.ts`,
    content: `/**
 * Kabiro OTLP/HTTP JSON trace reporter (auto-scaffolded by Kabiro Agents Studio).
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
    { key: "gen_ai.prompt.version", value: { stringValue: trace.promptVersion || ${JSON.stringify(promptVersion)} } },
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

function buildUniqueNamedFiles<T extends { name: string; content: string }>(
  items: readonly T[],
  fallbackPrefix: string,
  format: (fileSlug: string, item: T) => GeneratedFile,
): GeneratedFile[] {
  const used = new Set<string>();
  return items.map((item, i) => {
    let fileSlug = safeFileSlug(item.name, `${fallbackPrefix}-${i + 1}`);
    while (used.has(fileSlug)) fileSlug = `${fileSlug}-${i + 1}`;
    used.add(fileSlug);
    return format(fileSlug, item);
  });
}

/**
 * Generates clean, standard Mastra file-based agent files (`<mastraRoot>/agents/<slug>/...`)
 * for Fast-Path Git publishing so CI/CD builds and deploys the agent seamlessly.
 */
export function generateMastraAgentFiles(input: {
  mastraRoot?: string | undefined;
  slug: string;
  name: string;
  description: string;
  instructions: string;
  modelId: string | null;
  defaultModelId: string | null;
  reasoningEffort: AgentReasoningEffort | null;
  memoryEnabled: boolean;
  skills: readonly ProjectAgentSkill[];
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
  evals: readonly { name: string; prompt: string; expected: string }[];
  capabilities?: ProjectAgentCapabilitiesInput | null | undefined;
  bootstrap?:
    | {
        includeTelemetry?: boolean | undefined;
        includeIndex?: boolean | undefined;
        promptVersion?: string | undefined;
      }
    | undefined;
}): GeneratedFile[] {
  const slug = slugifyAgentName(input.slug || input.name);
  const cleanRoot = validateMastraRoot(input.mastraRoot);
  const root = `${cleanRoot}/agents/${slug}`;
  const modelId = input.modelId || input.defaultModelId || "openai/gpt-6.1-sol";
  const normalizedModel = modelId.includes("/") ? modelId : `openai/${modelId}`;
  const camelId =
    slug.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase()).replace(/^[^a-z]/i, "a") ||
    "agent";

  const configLines = [
    'import { agentConfig } from "@mastra/core/agent";',
    "",
    "export default agentConfig({",
    `  id: ${JSON.stringify(slug)},`,
    `  name: ${JSON.stringify(input.name)},`,
    ...(input.description.trim()
      ? [`  description: ${JSON.stringify(input.description.trim())},`]
      : []),
    `  model: ${JSON.stringify(normalizedModel)},`,
    ...(input.reasoningEffort !== null
      ? [
          normalizedModel.startsWith("google/")
            ? `  defaultOptions: { providerOptions: { google: { thinkingConfig: { thinkingLevel: ${JSON.stringify(input.reasoningEffort)} } } } },`
            : `  defaultOptions: { providerOptions: { openai: { reasoningEffort: ${JSON.stringify(input.reasoningEffort)} } } },`,
        ]
      : []),
    "});",
    "",
  ];

  const files: GeneratedFile[] = [
    { path: `${root}/config.ts`, content: configLines.join("\n") },
    {
      path: `${root}/instructions.md`,
      content: `${input.instructions.trim() || `You are ${input.name}.`}\n`,
    },
  ];

  const normalizedCapabilities = normalizeProjectAgentCapabilities(input.capabilities);
  if (hasActiveCapabilities(normalizedCapabilities)) {
    files.push({
      path: `${root}/capabilities.json`,
      content: `${JSON.stringify({ memory: input.memoryEnabled, ...normalizedCapabilities }, null, 2)}\n`,
    });
  }

  const enabledMcpServers = normalizedCapabilities.mcpServers.filter((srv) => srv.enabled);
  if (enabledMcpServers.length > 0) {
    const serverEntries = enabledMcpServers
      .map((srv) => {
        const key = JSON.stringify(srv.id);
        const authLine = srv.authEnvVar
          ? `\n      requestInit: process.env[${JSON.stringify(srv.authEnvVar)}] ? { headers: { Authorization: \`Bearer \${process.env[${JSON.stringify(srv.authEnvVar)}]}\` } } : undefined,`
          : "";
        return `    ${key}: {\n      url: new URL(${JSON.stringify(srv.url)}),${authLine}\n    },`;
      })
      .join("\n");
    files.push({
      path: `${cleanRoot}/mcp.ts`,
      content: `import { MCPClient } from "@mastra/mcp";\n\nexport const agentMcpClient = new MCPClient({\n  servers: {\n${serverEntries}\n  },\n});\n`,
    });
  }

  files.push(
    ...buildUniqueNamedFiles(input.skills, "skill", (fileSlug, skill) => ({
      path: `${root}/skills/${fileSlug}/SKILL.md`,
      content: `---\nname: ${skill.name}\n---\n\n${skill.content.trim()}\n`,
    })),
    ...buildUniqueNamedFiles(input.knowledgeDocs, "doc", (fileSlug, doc) => ({
      path: `${root}/knowledge/${fileSlug}.md`,
      content: `# ${doc.name}\n\n${doc.content.trim()}\n`,
    })),
  );

  if (input.evals.length > 0) {
    const casesJson = JSON.stringify(
      input.evals.map(({ name, prompt, expected }) => ({ name, prompt, expected })),
      null,
      2,
    );
    files.push({ path: `${root}/evals.json`, content: `${casesJson}\n` });
  }
  if (input.bootstrap?.includeTelemetry) {
    files.push(buildTelemetryFile(cleanRoot, input.bootstrap.promptVersion ?? "v1"));
  }
  if (input.bootstrap?.includeIndex) {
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
  return files;
}
