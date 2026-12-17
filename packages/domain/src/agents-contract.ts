import { z } from "zod";
import { commandArgv, nonEmpty, parseJsonContract, trimmed, trimmedOpt } from "./schema-primitives";

const RESERVED_TOP = new Set([".git", ".forgejo"]);
const CONTROL_TOP = new Set([".git", ".forgejo", ".kabiro"]);
const SAFE_SEGMENT = /^[a-zA-Z0-9._-]+$/;
const SAFE_AGENT_ID = /^[a-z][a-z0-9_-]{0,59}$/;
const SAFE_ENV_VAR = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const FORBIDDEN_AUTH_HEADERS = new Set([
  "host",
  "cookie",
  "origin",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "forwarded",
]);

function validatePathSegments(raw: string, forbiddenTop: ReadonlySet<string>): boolean {
  if (!raw || raw.length > 240 || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/"))
    return false;
  const segments = raw.split("/");
  if (segments.length > 16 || forbiddenTop.has((segments[0] ?? "").toLowerCase())) return false;
  return segments.every((s) => Boolean(s) && !/^\.{1,}$/.test(s) && SAFE_SEGMENT.test(s));
}

export const isSafeRepoRelativePath = (raw: string) => validatePathSegments(raw, RESERVED_TOP);
export const isSafeAgentContentPath = (raw: string) => validatePathSegments(raw, CONTROL_TOP);

const isSafeAuthHeaderName = (value: string) =>
  /^[a-zA-Z0-9-]+$/.test(value) &&
  !FORBIDDEN_AUTH_HEADERS.has(value.toLowerCase()) &&
  !/^(?:proxy-|x-forwarded-|x-kabiro-|sec-websocket-|x-original-|x-rewrite-)/.test(
    value.toLowerCase(),
  );

const repoRelativePath = trimmed(240).refine(
  isSafeRepoRelativePath,
  "Path must be a clean repository-relative path without traversal",
);
const agentContentPath = trimmed(240).refine(
  isSafeAgentContentPath,
  "Agent content path cannot traverse or target .kabiro/ control manifests",
);
const httpPath = nonEmpty(256).refine(
  (v) => v.startsWith("/") && !v.startsWith("//") && !v.includes("#") && !v.includes("\0"),
  "HTTP/WS path must be one absolute path without fragment",
);
const optionalEnvVar = (msg: string) =>
  trimmedOpt(80)
    .refine((v) => !v || SAFE_ENV_VAR.test(v), msg)
    .optional();

const agentRuntimeAdapterSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("http"),
    app: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,26}$/, "App id must match a declared .kabiro/system.json app"),
    chatPath: httpPath,
    protocol: z.enum(["kabiro", "openai"]).optional(),
    voiceWsPath: httpPath.optional(),
    authHeaderEnv: optionalEnvVar("authHeaderEnv must be UPPER_SNAKE_CASE"),
    authHeaderName: trimmedOpt(80)
      .refine((v) => !v || isSafeAuthHeaderName(v), "Unsafe or invalid authHeaderName")
      .optional(),
  }),
  z.strictObject({ kind: z.literal("command"), command: commandArgv }),
]);
export type AgentRuntimeAdapter = z.output<typeof agentRuntimeAdapterSchema>;

const manifestCapabilitiesSchema = z
  .strictObject({
    tools: z.array(trimmed(100)).max(40).default([]),
    mcpServers: z
      .array(
        z.strictObject({
          id: trimmed(80),
          name: trimmed(100),
          url: trimmed(500).refine((v) => /^https?:\/\//i.test(v), "MCP URL must use http(s)"),
          authEnvVar: optionalEnvVar("Auth env var must be UPPER_SNAKE_CASE"),
          enabled: z.boolean().default(true),
        }),
      )
      .max(16)
      .default([]),
    memory: z.boolean().default(true),
    guardrails: z.array(trimmed(100)).max(24).default([]),
    scorers: z.array(trimmed(100)).max(20).default([]),
    voice: z
      .strictObject({
        enabled: z.boolean().default(true),
        speaker: trimmedOpt(80).optional(),
        language: trimmedOpt(24).optional(),
      })
      .nullable()
      .default(null),
    channels: z.array(trimmed(40)).max(12).default([]),
    workflows: z.array(trimmed(100)).max(20).default([]),
  })
  .default({
    tools: [],
    mcpServers: [],
    memory: true,
    guardrails: [],
    scorers: [],
    voice: null,
    channels: [],
    workflows: [],
  });

const manifestAgentSchema = z.strictObject({
  id: z.string().regex(SAFE_AGENT_ID, "Agent id must be lowercase kebab-case"),
  name: trimmed(120),
  description: trimmedOpt(500).default(""),
  model: trimmedOpt(160).optional(),
  reasoningEffort: z.enum(["minimal", "low", "medium", "high"]).optional(),
  instructionsPath: agentContentPath.optional(),
  knowledgeDir: agentContentPath.optional(),
  evalsPath: agentContentPath
    .refine((v) => v.toLowerCase().endsWith(".json"), "evalsPath must point to a .json file")
    .optional(),
  subAgents: z.array(z.string().regex(SAFE_AGENT_ID)).max(20).default([]),
  capabilities: manifestCapabilitiesSchema,
  runtime: agentRuntimeAdapterSchema.optional(),
  evalCommand: commandArgv.optional(),
});

const agentsContract = z
  .strictObject({
    version: z.literal(1),
    agents: z.array(manifestAgentSchema).max(32),
    workflows: z
      .array(z.strictObject({ id: trimmed(80), name: trimmed(120), path: repoRelativePath }))
      .max(32)
      .default([]),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [index, agent] of value.agents.entries()) {
      if (seen.has(agent.id))
        ctx.addIssue({
          code: "custom",
          message: `Agent id "${agent.id}" is duplicated`,
          path: ["agents", index, "id"],
        });
      seen.add(agent.id);
    }
  });

export type AgentsContract = z.output<typeof agentsContract>;
export type ManifestAgentEntry = AgentsContract["agents"][number];

export class AgentsContractError extends Error {
  override readonly name = "AgentsContractError";
}

export const parseAgentsContract = (content: string): AgentsContract =>
  parseJsonContract(content, ".kabiro/agents.json", agentsContract, AgentsContractError);

const hasCustomCapabilities = (c: ManifestAgentEntry["capabilities"]) =>
  c.tools.length > 0 ||
  c.mcpServers.length > 0 ||
  !c.memory ||
  c.guardrails.length > 0 ||
  c.scorers.length > 0 ||
  c.voice !== null ||
  c.channels.length > 0 ||
  c.workflows.length > 0;

/** Non-destructively adds or updates a single agent entry in `.kabiro/agents.json`. */
export function upsertAgentsManifestEntry(
  existingContent: string | undefined,
  entry: z.input<typeof manifestAgentSchema>,
): string {
  const validated = manifestAgentSchema.parse(entry);
  const base: AgentsContract = existingContent?.trim()
    ? parseAgentsContract(existingContent)
    : { version: 1, agents: [], workflows: [] };
  const idx = base.agents.findIndex((a) => a.id === validated.id);
  const nextAgents =
    idx >= 0 ? base.agents.map((a, i) => (i === idx ? validated : a)) : [...base.agents, validated];
  const compactAgent = (a: ManifestAgentEntry) => ({
    id: a.id,
    name: a.name,
    ...(a.description ? { description: a.description } : {}),
    ...(a.model ? { model: a.model } : {}),
    ...(a.reasoningEffort ? { reasoningEffort: a.reasoningEffort } : {}),
    ...(a.instructionsPath ? { instructionsPath: a.instructionsPath } : {}),
    ...(a.knowledgeDir ? { knowledgeDir: a.knowledgeDir } : {}),
    ...(a.evalsPath ? { evalsPath: a.evalsPath } : {}),
    ...(a.subAgents.length > 0 ? { subAgents: a.subAgents } : {}),
    ...(hasCustomCapabilities(a.capabilities) ? { capabilities: a.capabilities } : {}),
    ...(a.runtime ? { runtime: a.runtime } : {}),
    ...(a.evalCommand ? { evalCommand: a.evalCommand } : {}),
  });
  return `${JSON.stringify(
    {
      version: 1,
      agents: nextAgents.map(compactAgent),
      ...(base.workflows.length > 0 ? { workflows: base.workflows } : {}),
    },
    null,
    2,
  )}\n`;
}
