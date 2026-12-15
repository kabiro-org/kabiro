import { z } from "zod";
import { nonEmpty, trimmed, trimmedOpt } from "./schema-primitives";

const RESERVED_TOP_SEGMENTS = new Set([".git", ".forgejo"]);
const CONTROL_TOP_SEGMENTS = new Set([".git", ".forgejo", ".kabiro"]);
const SAFE_SEGMENT = /^[a-zA-Z0-9._-]+$/;
const SAFE_AGENT_ID = /^[a-z][a-z0-9-]{0,59}$/;
const SAFE_APP_ID = /^[a-z][a-z0-9-]{0,26}$/;
const SAFE_ENV_VAR = /^[A-Z][A-Z0-9_]{0,79}$/;
const SAFE_HEADER_NAME = /^[a-zA-Z0-9-]+$/;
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
const SHELL_BINS = new Set([
  "ash",
  "bash",
  "csh",
  "dash",
  "fish",
  "ksh",
  "mksh",
  "rbash",
  "sh",
  "tcsh",
  "zsh",
]);
const JS_EVAL_BINS = new Set(["bun", "node", "nodejs", "tsx"]);
const RUBY_PERL_BINS = new Set(["perl", "ruby"]);
const SHELL_WRAPPER_BINS = new Set([
  "busybox",
  "command",
  "exec",
  "ionice",
  "nice",
  "nohup",
  "stdbuf",
  "time",
  "timeout",
]);
const NODE_VALUE_FLAGS = new Set([
  "-C",
  "-r",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--import",
  "--loader",
  "--require",
  "--title",
]);
const PYTHON_VALUE_FLAGS = new Set(["-W", "-X", "-m"]);
const RUBY_PERL_VALUE_FLAGS = new Set(["-C", "-F", "-I", "-K", "-M", "-m", "-r", "-x"]);

function validatePathSegments(raw: string, forbiddenTop: ReadonlySet<string>): boolean {
  if (!raw || raw.length > 240 || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/")) {
    return false;
  }
  const segments = raw.split("/");
  if (segments.length > 16) return false;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] ?? "";
    if (!seg || seg === "." || seg === ".." || /^\.{2,}$/.test(seg) || !SAFE_SEGMENT.test(seg)) {
      return false;
    }
    if (i === 0 && forbiddenTop.has(seg.toLowerCase())) return false;
  }
  return true;
}

export function isSafeRepoRelativePath(raw: string): boolean {
  return validatePathSegments(raw, RESERVED_TOP_SEGMENTS);
}

/** Content paths (instructions, knowledge, evals) may never target `.kabiro/` control manifests. */
export function isSafeAgentContentPath(raw: string): boolean {
  return validatePathSegments(raw, CONTROL_TOP_SEGMENTS);
}

function isSafeAuthHeaderName(value: string): boolean {
  if (!SAFE_HEADER_NAME.test(value)) return false;
  const lower = value.toLowerCase();
  if (FORBIDDEN_AUTH_HEADERS.has(lower)) return false;
  return !/^(?:proxy-|x-forwarded-|x-kabiro-|sec-websocket-|x-original-|x-rewrite-)/.test(lower);
}

function commandBasename(arg: string | undefined): string {
  return (arg?.split("/").at(-1) ?? "").toLowerCase().replace(/\.exe$/, "");
}

function isPythonBin(bin: string): boolean {
  return /^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*)$/.test(bin);
}

function hasInlineFlagBeforeScript(
  args: readonly string[],
  isInlineFlag: (arg: string) => boolean,
  valueFlags: ReadonlySet<string>,
): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") return false;
    if (isInlineFlag(arg)) return true;
    if (valueFlags.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith("-") || arg === "-") return false;
  }
  return false;
}

function skipLeadingFlags(
  argv: readonly string[],
  start: number,
  valueFlags: ReadonlySet<string>,
): number {
  let idx = start;
  while (idx < argv.length && (argv[idx] ?? "").startsWith("-")) {
    const arg = argv[idx] ?? "";
    idx += valueFlags.has(arg) ? 2 : 1;
  }
  return idx;
}

const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir"]);
const TIMEOUT_VALUE_FLAGS = new Set(["-s", "-k", "--signal", "--kill-after"]);
const GENERIC_WRAPPER_VALUE_FLAGS = new Set(["-n", "-o", "-i", "-e"]);
const NPX_VALUE_FLAGS = new Set(["-p", "--package"]);
const RUNNER_VALUE_FLAGS = new Set(["--with", "--python", "-p"]);

function unwrapEnvPrefix(
  argv: readonly string[],
  start: number,
): { blocked: true } | { next: number } {
  let idx = start + 1;
  while (idx < argv.length) {
    const arg = argv[idx] ?? "";
    if (arg === "--") return { next: idx + 1 };
    if (/^-[a-zA-Z]*S/.test(arg) || arg === "--split-string" || arg.startsWith("--split-string=")) {
      return { blocked: true };
    }
    if (ENV_VALUE_FLAGS.has(arg)) idx += 2;
    else if (arg.startsWith("-") || arg.includes("=")) idx += 1;
    else return { next: idx };
  }
  return { next: idx };
}

function unwrapPrefixWrapper(
  argv: readonly string[],
  idx: number,
  bin: string,
): { blocked: true } | { next: number } | null {
  if (bin === "env") return unwrapEnvPrefix(argv, idx);
  if (SHELL_WRAPPER_BINS.has(bin)) {
    const flags = bin === "timeout" ? TIMEOUT_VALUE_FLAGS : GENERIC_WRAPPER_VALUE_FLAGS;
    const afterFlags = skipLeadingFlags(argv, idx + 1, flags);
    return { next: bin === "timeout" ? Math.min(argv.length, afterFlags + 1) : afterFlags };
  }
  if (bin === "npx" || bin === "bunx") {
    return { next: skipLeadingFlags(argv, idx + 1, NPX_VALUE_FLAGS) };
  }
  if (bin === "uv" || bin === "pnpm" || bin === "npm" || bin === "yarn") {
    const subIdx = argv.findIndex((arg, i) => i > idx && !arg.startsWith("-"));
    const sub = subIdx > idx ? argv[subIdx] : undefined;
    if ((bin === "uv" && sub === "run") || (bin !== "uv" && sub === "exec")) {
      return { next: skipLeadingFlags(argv, subIdx + 1, RUNNER_VALUE_FLAGS) };
    }
    return { next: argv.length };
  }
  if (bin === "bun" && (argv[idx + 1] === "x" || argv[idx + 1] === "run")) {
    return { next: idx + 2 };
  }
  return null;
}

function checkInterpreterInlineFlag(bin: string, rest: readonly string[]): boolean {
  if (SHELL_BINS.has(bin)) {
    return rest.some(
      (arg) => /^-[a-zA-Z]*c/.test(arg) || arg === "--command" || arg.startsWith("--command="),
    );
  }
  if (bin === "deno") {
    return rest.find((arg) => !arg.startsWith("-")) === "eval";
  }
  if (JS_EVAL_BINS.has(bin)) {
    return hasInlineFlagBeforeScript(
      rest,
      (arg) =>
        arg === "--eval" ||
        arg.startsWith("--eval=") ||
        arg === "--print" ||
        arg.startsWith("--print=") ||
        /^-[a-zA-Z]*[ep]/.test(arg),
      NODE_VALUE_FLAGS,
    );
  }
  if (isPythonBin(bin)) {
    return hasInlineFlagBeforeScript(rest, (arg) => /^-[a-zA-Z]*c/.test(arg), PYTHON_VALUE_FLAGS);
  }
  if (RUBY_PERL_BINS.has(bin)) {
    return hasInlineFlagBeforeScript(
      rest,
      (arg) => (bin === "perl" ? /^-[a-zA-Z]*[eE]/.test(arg) : /^-[a-zA-Z]*e/.test(arg)),
      RUBY_PERL_VALUE_FLAGS,
    );
  }
  return false;
}

/**
 * Blocks inline shell/interpreter execution flags (`sh -c`, `node -e`, `python -c`,
 * `ruby -e`, `perl -e`, `deno eval`, `env -S`, etc.), including through common wrappers
 * like `env`, `busybox`, `uv run`, `npx`, `bunx`, `pnpm exec`, `timeout`, and `nice`.
 */
function usesInlineCodeFlag(argv: readonly string[]): boolean {
  let idx = 0;
  while (idx < argv.length) {
    const bin = commandBasename(argv[idx]);
    if (!bin) return false;
    const unwrapped = unwrapPrefixWrapper(argv, idx, bin);
    if (unwrapped) {
      if ("blocked" in unwrapped) return true;
      idx = unwrapped.next;
      continue;
    }
    return checkInterpreterInlineFlag(bin, argv.slice(idx + 1));
  }
  return false;
}

const repoRelativePath = trimmed(240).refine(
  isSafeRepoRelativePath,
  "Path must be a clean repository-relative path without traversal",
);

const agentContentPath = trimmed(240).refine(
  isSafeAgentContentPath,
  "Agent content path cannot traverse or target .kabiro/ control manifests",
);

const agentEvalsPath = agentContentPath.refine(
  (value) => value.toLowerCase().endsWith(".json"),
  "evalsPath must point to a .json file",
);

const httpPath = nonEmpty(256).refine(
  (value) =>
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("?") &&
    !value.includes("#") &&
    !value.includes("\0"),
  "HTTP/WS path must be one absolute path without query or fragment",
);

const commandArgv = z
  .array(
    nonEmpty(1_024).refine((value) => !value.includes("\0"), {
      message: "Command argument contains a null byte",
    }),
  )
  .min(1)
  .max(32)
  .refine((value) => !usesInlineCodeFlag(value), {
    message: "Commands cannot use inline shell or script evaluation flags (-c / -e / --eval / -p)",
  });

const agentMcpServerEntry = z.strictObject({
  id: trimmed(80),
  name: trimmed(100),
  url: trimmed(500).refine((v) => /^https?:\/\//i.test(v), "MCP URL must use http(s)"),
  authEnvVar: trimmedOpt(80)
    .refine((v) => !v || SAFE_ENV_VAR.test(v), "Auth env var must be UPPER_SNAKE_CASE")
    .optional(),
  enabled: z.boolean().default(true),
});

const agentRuntimeAdapterSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("http"),
    app: z.string().regex(SAFE_APP_ID, "App id must match a declared .kabiro/system.json app"),
    chatPath: httpPath,
    voiceWsPath: httpPath.optional(),
    authHeaderEnv: trimmedOpt(80)
      .refine((v) => !v || SAFE_ENV_VAR.test(v), "authHeaderEnv must be UPPER_SNAKE_CASE")
      .optional(),
    authHeaderName: trimmedOpt(80)
      .refine((v) => !v || isSafeAuthHeaderName(v), "Unsafe or invalid authHeaderName")
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("command"),
    command: commandArgv,
  }),
]);

export type AgentRuntimeAdapter = z.output<typeof agentRuntimeAdapterSchema>;

const manifestCapabilitiesSchema = z
  .strictObject({
    tools: z.array(trimmed(100)).max(40).default([]),
    mcpServers: z.array(agentMcpServerEntry).max(16).default([]),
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
  evalsPath: agentEvalsPath.optional(),
  subAgents: z.array(z.string().regex(SAFE_AGENT_ID)).max(20).default([]),
  capabilities: manifestCapabilitiesSchema,
  runtime: agentRuntimeAdapterSchema.optional(),
  evalCommand: commandArgv.optional(),
});

const manifestWorkflowSchema = z.strictObject({
  id: trimmed(80),
  name: trimmed(120),
  path: repoRelativePath,
});

const agentsContract = z
  .strictObject({
    version: z.literal(1),
    agents: z.array(manifestAgentSchema).max(32),
    workflows: z.array(manifestWorkflowSchema).max(32).default([]),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [index, agent] of value.agents.entries()) {
      if (seen.has(agent.id)) {
        ctx.addIssue({
          code: "custom",
          message: `Agent id "${agent.id}" is duplicated`,
          path: ["agents", index, "id"],
        });
      }
      seen.add(agent.id);
    }
  });

export type AgentsContract = z.output<typeof agentsContract>;
export type ManifestAgentEntry = AgentsContract["agents"][number];

export class AgentsContractError extends Error {
  override readonly name = "AgentsContractError";
}

export function parseAgentsContract(content: string): AgentsContract {
  if (new TextEncoder().encode(content).byteLength > 64 * 1_024) {
    throw new AgentsContractError(".kabiro/agents.json exceeds 64 KiB");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(content);
  } catch {
    throw new AgentsContractError(".kabiro/agents.json is not valid JSON");
  }
  const parsed = agentsContract.safeParse(decoded);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const location = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new AgentsContractError(
      `.kabiro/agents.json is invalid${location}: ${issue?.message ?? "unknown error"}`,
    );
  }
  return parsed.data;
}

function hasCustomCapabilities(c: ManifestAgentEntry["capabilities"]): boolean {
  return (
    c.tools.length > 0 ||
    c.mcpServers.length > 0 ||
    c.memory === false ||
    c.guardrails.length > 0 ||
    c.scorers.length > 0 ||
    c.voice !== null ||
    c.channels.length > 0 ||
    c.workflows.length > 0
  );
}

/** Non-destructively adds or updates a single agent entry in `.kabiro/agents.json`. */
export function upsertAgentsManifestEntry(
  existingContent: string | undefined,
  entry: z.input<typeof manifestAgentSchema>,
): string {
  const validatedEntry = manifestAgentSchema.parse(entry);
  const base: AgentsContract = existingContent?.trim()
    ? parseAgentsContract(existingContent)
    : { version: 1, agents: [], workflows: [] };
  const idx = base.agents.findIndex((a) => a.id === validatedEntry.id);
  const nextAgents =
    idx >= 0
      ? base.agents.map((a, i) => (i === idx ? validatedEntry : a))
      : [...base.agents, validatedEntry];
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
