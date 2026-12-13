import { parseDocument } from "yaml";
import { z } from "zod";
import { type SetupInspectionOutput, setupFile, setupInspectionOutput } from "#domain/project";
import { parseSystemContract } from "#domain/system-contract";
import {
  parseSubstrateProjectTemplate,
  SubstrateProjectTemplateError,
} from "#runtime-kubernetes/substrate-project-template";

export const setupInspectionTimeoutMS = 120_000;
export const requiredConfiguration = [
  ".kabiro/actor-template.json",
  ".kabiro/system.json",
  ".forgejo/workflows/kabiro-verification.yml",
];
export const configurationPath = (path: string) => setupFile.shape.path.safeParse(path).success;

const REQUIRED_RECOVERY =
  "The proposal omitted required configuration. Retry to request all missing files. Answers and source are unchanged.";
const VALIDATION_FEEDBACK_PREFIX = "Proposed ";

export class SetupConfigurationError extends Error {
  readonly kind: "required" | "workflow" | "proposal";
  readonly recovery: string;
  constructor(kind: "required" | "workflow" | "proposal", message: string) {
    super(message);
    this.name = "SetupConfigurationError";
    this.kind = kind;
    this.recovery =
      kind === "required"
        ? REQUIRED_RECOVERY
        : kind === "workflow"
          ? `Proposed verification workflow was invalid (${message}). Previous answers and source are unchanged; retry when ready.`
          : `Proposed setup configuration was invalid (${message}). Previous answers and source are unchanged; retry when ready.`;
  }
}

export const setupConfigurationFeedback = (failure: string | null) => {
  const trimmed = failure?.trim();
  if (!trimmed) return undefined;
  if (trimmed === REQUIRED_RECOVERY || trimmed.startsWith(VALIDATION_FEEDBACK_PREFIX))
    return trimmed;
  return undefined;
};

function validateActorTemplate(content: string) {
  const template = parseSubstrateProjectTemplate(content);
  if (template.containers.some((c) => c.env?.some(({ value }) => /\$\{|\$\(/.test(value))))
    throw new SubstrateProjectTemplateError(
      `Project ActorTemplate environment values are literals; \${...} and $(...) interpolation is not supported. Configure Project Environments or use literal values.`,
    );
}

export async function validateRepositoryActorTemplate(
  configuration: string,
  read: (path: string) => Promise<string>,
): Promise<void> {
  const unsafePath =
    !configuration ||
    configuration.length > 500 ||
    /[$\\:%?#]/.test(configuration) ||
    [...configuration].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127) ||
    configuration.split("/").some((part) => !part || part === "." || part === "..");
  if (unsafePath)
    throw new Error(
      "ActorTemplate validation needs a fixed repository-relative ActorTemplate path",
    );
  const content = await read(configuration);
  if (Buffer.byteLength(content) > 64_000)
    throw new Error("ActorTemplate configuration exceeds its size bound");
  validateActorTemplate(content);
}

const workflowSchema = z
  .object({
    on: z.union([
      z.literal("pull_request"),
      z.array(z.string()),
      z.record(z.string(), z.unknown()),
    ]),
    jobs: z.record(
      z.string(),
      z
        .object({
          "runs-on": z.literal("kabiro-verification"),
          steps: z.array(z.object({ run: z.string().min(1) }).loose()).min(1),
        })
        .loose(),
    ),
  })
  .loose();

function validateWorkflow(content: string) {
  const doc = parseDocument(content, { uniqueKeys: true });
  if (doc.errors.length)
    throw new SetupConfigurationError("workflow", "Configuration is invalid YAML");
  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: 20 });
  } catch (cause) {
    throw new SetupConfigurationError(
      "workflow",
      cause instanceof Error ? cause.message : "Configuration has excessive YAML alias count",
    );
  }
  const parsed = workflowSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const location = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new SetupConfigurationError(
      "workflow",
      `Verification workflow is invalid${location}: ${issue?.message ?? "schema validation failed"}`,
    );
  }
  const value = parsed.data;
  const onPR =
    typeof value.on === "string"
      ? true
      : Array.isArray(value.on)
        ? value.on.includes("pull_request")
        : "pull_request" in value.on;
  if (!onPR || Object.keys(value.jobs).length !== 1)
    throw new SetupConfigurationError(
      "workflow",
      "Verification needs one assigned runner job on pull requests",
    );
}

export function validateConfiguration(
  files: readonly { path: string; content: string }[],
  _paths: readonly string[],
) {
  for (const file of setupInspectionOutput.shape.files.parse(files)) {
    if (file.path === ".kabiro/actor-template.json") validateActorTemplate(file.content);
    else if (file.path === ".kabiro/system.json") parseSystemContract(file.content);
    else if (file.path === ".forgejo/workflows/kabiro-verification.yml")
      validateWorkflow(file.content);
  }
}

export function validateSetupProposal(
  output: SetupInspectionOutput,
  existingPaths: readonly string[],
) {
  setupInspectionOutput.parse(output);
  const paths = output.files.map((file) => file.path);
  if (new Set(paths).size !== paths.length || paths.some((path) => existingPaths.includes(path)))
    throw new SetupConfigurationError("proposal", "Setup cannot overwrite existing files");
  if (output.questions.length && output.files.length)
    throw new SetupConfigurationError(
      "proposal",
      "Resolve open questions before proposing configuration files",
    );
  validateConfiguration(output.files, [...existingPaths, ...paths]);
  if (
    !output.questions.length &&
    requiredConfiguration.some((path) => !existingPaths.includes(path) && !paths.includes(path))
  )
    throw new SetupConfigurationError(
      "required",
      "Setup proposal does not contain the missing required files",
    );
}

export type RepositoryAdoptionReport = {
  ready: boolean;
  factoryFiles: { present: string[]; missing: string[] };
  runtimes: string[];
  ciFiles: string[];
  iac: {
    pulumi: string[];
    terraform: string[];
    kubernetes: string[];
    compose: string[];
    platformConfig: string[];
  };
  agents: { frameworks: string[]; files: string[]; mcpConfigs: string[] };
  envTemplates: string[];
  recommendations: string[];
};

const RUNTIME_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["node", /^package\.json$/],
  ["bun", /^(?:bun\.lockb?|bunfig\.toml)$/],
  ["python", /^(?:pyproject\.toml|requirements\.txt|uv\.lock)$/],
  ["go", /^go\.mod$/],
  ["rust", /^cargo\.toml$/],
  ["java", /^(?:pom\.xml|build\.gradle(?:\.kts)?)$/],
  ["docker", /^dockerfile(?:\.|$)/],
  ["mise", /^mise\.toml$/],
];

const PLATFORM_CONFIGS = new Set([
  "fly.toml",
  "wrangler.toml",
  "wrangler.jsonc",
  "vercel.json",
  "render.yaml",
]);

function adoptionRecommendations(input: {
  missing: string[];
  ciFiles: string[];
  iac: RepositoryAdoptionReport["iac"];
  agents: RepositoryAdoptionReport["agents"];
  envTemplates: string[];
}): string[] {
  const list: string[] = [];
  if (input.missing.length)
    list.push(
      `Add missing Kabiro Factory files (${input.missing.join(", ")}) and validate them via setup({ action: "validate" }).`,
    );
  if (
    input.ciFiles.some((f) => f.startsWith(".github/workflows/")) &&
    input.missing.includes(".forgejo/workflows/kabiro-verification.yml")
  )
    list.push(
      "Translate existing CI test/lint checks into .forgejo/workflows/kabiro-verification.yml (runs-on: kabiro-verification).",
    );
  const { pulumi, terraform, kubernetes, compose, platformConfig } = input.iac;
  if (
    pulumi.length ||
    terraform.length ||
    kubernetes.length ||
    compose.length ||
    platformConfig.length
  )
    list.push(
      "Existing infrastructure/hosting config detected. Author production IaC and CI/CD delivery workflows through Kabiro's Orchestrator for GitOps handover from immutable Releases.",
    );
  if (input.agents.files.length || input.agents.mcpConfigs.length)
    list.push(
      'Existing AI agent/workflow files detected. Register or sync them into Agents Studio via agents({ action: "syncRepo" }) or agents({ action: "upsertAgent" }).',
    );
  if (input.envTemplates.length)
    list.push(
      `Environment template detected (${input.envTemplates.slice(0, 3).join(", ")}). Configure secrets in Kabiro Project Environments instead of committing credentials.`,
    );
  return list;
}

function classifyPath(
  path: string,
  acc: {
    runtimes: Set<string>;
    frameworks: Set<string>;
    ciFiles: string[];
    envTemplates: string[];
    agentFiles: string[];
    mcpConfigs: string[];
    iac: RepositoryAdoptionReport["iac"];
  },
) {
  const lower = path.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  for (const [name, pattern] of RUNTIME_RULES) if (pattern.test(base)) acc.runtimes.add(name);
  if (
    /^\.(?:github|forgejo)\/workflows\//.test(lower) ||
    base === ".gitlab-ci.yml" ||
    base === "makefile"
  )
    acc.ciFiles.push(path);
  if (/^pulumi\.ya?ml$/.test(base)) acc.iac.pulumi.push(path);
  else if (/\.tf(?:vars)?$/.test(lower)) acc.iac.terraform.push(path);
  else if (base === "chart.yaml" || /^(?:k8s|kubernetes|manifests|deploy\/k8s)\//.test(lower))
    acc.iac.kubernetes.push(path);
  else if (/^(?:docker-)?compose\.ya?ml$/.test(base)) acc.iac.compose.push(path);
  else if (PLATFORM_CONFIGS.has(base)) acc.iac.platformConfig.push(path);
  if (/^\.?mcp\.json$/.test(base)) acc.mcpConfigs.push(path);
  if (base === "langgraph.json") {
    acc.frameworks.add("langgraph");
    acc.agentFiles.push(path);
  } else if (/(?:^|\/)mastra\//.test(lower)) {
    acc.frameworks.add("mastra");
    acc.agentFiles.push(path);
  } else if (/(?:^|\/)(?:agents|workflows|prompts|evals)\//.test(lower)) acc.agentFiles.push(path);
  if (/^\.env\.(?:example|sample|template)$/.test(base)) acc.envTemplates.push(path);
}

export function scanRepositoryAdoption(rawPaths: readonly string[]): RepositoryAdoptionReport {
  const paths = [
    ...new Set(
      rawPaths
        .map((p) =>
          p
            .replace(/\\/g, "/")
            .replace(/^(?:\.\/|\/)+/, "")
            .trim(),
        )
        .filter(Boolean),
    ),
  ];
  const present = requiredConfiguration.filter((req) => paths.includes(req));
  const missing = requiredConfiguration.filter((req) => !paths.includes(req));
  const acc = {
    runtimes: new Set<string>(),
    frameworks: new Set<string>(),
    ciFiles: [] as string[],
    envTemplates: [] as string[],
    agentFiles: [] as string[],
    mcpConfigs: [] as string[],
    iac: {
      pulumi: [] as string[],
      terraform: [] as string[],
      kubernetes: [] as string[],
      compose: [] as string[],
      platformConfig: [] as string[],
    },
  };
  for (const path of paths) classifyPath(path, acc);
  const boundedIac = {
    pulumi: acc.iac.pulumi.slice(0, 10),
    terraform: acc.iac.terraform.slice(0, 20),
    kubernetes: acc.iac.kubernetes.slice(0, 20),
    compose: acc.iac.compose.slice(0, 10),
    platformConfig: acc.iac.platformConfig.slice(0, 10),
  };
  const agents = {
    frameworks: [...acc.frameworks].sort(),
    files: acc.agentFiles.slice(0, 25),
    mcpConfigs: acc.mcpConfigs.slice(0, 10),
  };
  return {
    ready: missing.length === 0,
    factoryFiles: { present, missing },
    runtimes: [...acc.runtimes].sort(),
    ciFiles: acc.ciFiles.slice(0, 20),
    iac: boundedIac,
    agents,
    envTemplates: acc.envTemplates.slice(0, 10),
    recommendations: adoptionRecommendations({
      missing,
      ciFiles: acc.ciFiles,
      iac: boundedIac,
      agents,
      envTemplates: acc.envTemplates,
    }),
  };
}

export function validateAdoptionFiles(files: readonly { path: string; content: string }[]): {
  valid: boolean;
  errors: Array<{ path: string; message: string }>;
} {
  const errors: Array<{ path: string; message: string }> = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) {
      errors.push({ path: file.path, message: "Duplicate file path in validation batch" });
      continue;
    }
    seen.add(file.path);
    try {
      validateConfiguration([file], []);
    } catch (cause) {
      errors.push({
        path: file.path,
        message: cause instanceof Error ? cause.message : "Invalid configuration file",
      });
    }
  }
  return { valid: errors.length === 0, errors };
}
