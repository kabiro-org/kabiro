import {
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentSkill,
  safeFileSlug,
  slugifyAgentName,
} from "./agent-schemas";
import {
  hasActiveCapabilities,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilitiesInput,
} from "./mastra-integrations";

type GeneratedFile = { path: string; content: string };

function buildTelemetryFile(cleanRoot: string, promptVersion: string): GeneratedFile {
  return {
    path: `${cleanRoot}/telemetry.ts`,
    content: [
      "/**",
      " * Kabiro OTLP/HTTP JSON trace reporter (auto-scaffolded by Kabiro Agents Studio).",
      " * Set KABIRO_OTEL_ENDPOINT (or OTEL_EXPORTER_OTLP_ENDPOINT) to your project's",
      " * Signals & Delivery OTel hook URL — never hardcode the hook URL in Git.",
      " */",
      "export type AgentTraceReport = {",
      "  agentName: string;",
      "  model?: string;",
      "  promptVersion?: string;",
      "  environment?: string;",
      "  inputText: string;",
      "  outputText?: string;",
      "  errorMessage?: string;",
      "  durationMs: number;",
      "  inputTokens?: number;",
      "  outputTokens?: number;",
      "  feedbackScore?: number;",
      "};",
      "",
      "export async function reportAgentTrace(trace: AgentTraceReport): Promise<void> {",
      '  const raw = (process.env.KABIRO_OTEL_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "").trim().replace(/\\/+$/, "");',
      "  if (!raw) return;",
      '  const url = raw.endsWith("/v1/traces") ? raw : raw + "/v1/traces";',
      "  const endNs = BigInt(Date.now()) * 1_000_000n;",
      "  const startNs = endNs - BigInt(Math.max(1, Math.round(trace.durationMs))) * 1_000_000n;",
      "  const attributes: Array<{ key: string; value: Record<string, string | number> }> = [",
      '    { key: "gen_ai.agent.name", value: { stringValue: trace.agentName } },',
      `    { key: "gen_ai.prompt.version", value: { stringValue: trace.promptVersion || ${JSON.stringify(promptVersion)} } },`,
      '    { key: "gen_ai.prompt", value: { stringValue: trace.inputText.slice(0, 4000) } },',
      "  ];",
      '  if (trace.model) attributes.push({ key: "gen_ai.request.model", value: { stringValue: trace.model } });',
      '  if (trace.outputText) attributes.push({ key: "gen_ai.completion", value: { stringValue: trace.outputText.slice(0, 4000) } });',
      '  if (trace.inputTokens !== undefined) attributes.push({ key: "gen_ai.usage.input_tokens", value: { intValue: String(trace.inputTokens) } });',
      '  if (trace.outputTokens !== undefined) attributes.push({ key: "gen_ai.usage.output_tokens", value: { intValue: String(trace.outputTokens) } });',
      '  if (trace.feedbackScore !== undefined) attributes.push({ key: "feedback.score", value: { doubleValue: trace.feedbackScore } });',
      "  await fetch(url, {",
      '    method: "POST",',
      '    headers: { "content-type": "application/json" },',
      "    body: JSON.stringify({",
      "      resourceSpans: [",
      "        {",
      "          resource: {",
      "            attributes: [",
      '              { key: "service.name", value: { stringValue: process.env.OTEL_SERVICE_NAME || trace.agentName } },',
      '              { key: "deployment.environment.name", value: { stringValue: trace.environment || process.env.NODE_ENV || "production" } },',
      "            ],",
      "          },",
      "          scopeSpans: [",
      "            {",
      "              spans: [",
      "                {",
      '                  traceId: crypto.randomUUID().replaceAll("-", ""),',
      '                  spanId: crypto.randomUUID().replaceAll("-", "").slice(0, 16),',
      '                  name: "agent." + trace.agentName,',
      "                  startTimeUnixNano: startNs.toString(),",
      "                  endTimeUnixNano: endNs.toString(),",
      "                  status: trace.errorMessage ? { code: 2, message: trace.errorMessage } : { code: 1 },",
      "                  attributes,",
      "                },",
      "              ],",
      "            },",
      "          ],",
      "        },",
      "      ],",
      "    }),",
      "    signal: AbortSignal.timeout(3_000),",
      "  }).catch(() => undefined);",
      "}",
      "",
    ].join("\n"),
  };
}

function buildMastraIndexFile(cleanRoot: string, slug: string, camelId: string): GeneratedFile {
  return {
    path: `${cleanRoot}/index.ts`,
    content: [
      'import { readFileSync } from "node:fs";',
      'import { Mastra } from "@mastra/core";',
      'import { Agent } from "@mastra/core/agent";',
      `import ${camelId}Config from "./agents/${slug}/config";`,
      'export { reportAgentTrace } from "./telemetry";',
      "",
      `const ${camelId}Instructions = readFileSync(new URL("./agents/${slug}/instructions.md", import.meta.url), "utf8").trim();`,
      "",
      `export const ${camelId}Agent = new Agent({`,
      `  ...${camelId}Config,`,
      `  instructions: ${camelId}Instructions,`,
      "});",
      "",
      "export const mastra = new Mastra({",
      `  agents: { ${camelId}: ${camelId}Agent },`,
      "});",
      "",
    ].join("\n"),
  };
}

function buildSkillFiles(root: string, skills: readonly ProjectAgentSkill[]): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const usedPaths = new Set<string>();
  for (let i = 0; i < skills.length; i += 1) {
    const skill = skills[i];
    if (!skill) continue;
    let fileSlug = safeFileSlug(skill.name, `skill-${i + 1}`);
    while (usedPaths.has(fileSlug)) fileSlug = `${fileSlug}-${i + 1}`;
    usedPaths.add(fileSlug);
    files.push({
      path: `${root}/skills/${fileSlug}/SKILL.md`,
      content: `---\nname: ${skill.name}\n---\n\n${skill.content.trim()}\n`,
    });
  }
  return files;
}

function buildKnowledgeFiles(
  root: string,
  docs: readonly ProjectAgentKnowledgeDoc[],
): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const usedPaths = new Set<string>();
  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i];
    if (!doc) continue;
    let fileSlug = safeFileSlug(doc.name, `doc-${i + 1}`);
    while (usedPaths.has(fileSlug)) fileSlug = `${fileSlug}-${i + 1}`;
    usedPaths.add(fileSlug);
    files.push({
      path: `${root}/knowledge/${fileSlug}.md`,
      content: `# ${doc.name}\n\n${doc.content.trim()}\n`,
    });
  }
  return files;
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
  temperature: number | null;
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
  const cleanRoot =
    (input.mastraRoot ?? "src/mastra")
      .trim()
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.\./g, "") || "src/mastra";
  const root = `${cleanRoot}/agents/${slug}`;
  const modelId = input.modelId || input.defaultModelId || "openai/gpt-6.1-sol";
  const normalizedModel = modelId.includes("/") ? modelId : `openai/${modelId}`;
  const camelId =
    slug.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase()).replace(/^[^a-z]/i, "a") ||
    "agent";
  const promptVersion = input.bootstrap?.promptVersion ?? "v1";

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
    ...(input.temperature !== null
      ? [`  defaultOptions: { modelSettings: { temperature: ${input.temperature} } },`]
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

  files.push(...buildSkillFiles(root, input.skills));
  files.push(...buildKnowledgeFiles(root, input.knowledgeDocs));

  if (input.evals.length > 0) {
    const casesJson = JSON.stringify(
      input.evals.map((e) => ({ name: e.name, prompt: e.prompt, expected: e.expected })),
      null,
      2,
    );
    files.push({ path: `${root}/evals.json`, content: `${casesJson}\n` });
  }

  if (input.bootstrap?.includeTelemetry) {
    files.push(buildTelemetryFile(cleanRoot, promptVersion));
  }

  if (input.bootstrap?.includeIndex) {
    files.push(buildMastraIndexFile(cleanRoot, slug, camelId));
  }

  return files;
}
