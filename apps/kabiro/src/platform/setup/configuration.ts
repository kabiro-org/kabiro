import { parseDocument } from "yaml";
import { z } from "zod";
import { type SetupInspectionOutput, setupFile, setupInspectionOutput } from "#domain/project";
import { parseSystemContract } from "#domain/system-contract";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";

// Configuration authoring uses the same invocation window as Project planning.
// Caller cancellation, request count and source/output bounds remain independent.
export const setupInspectionTimeoutMS = 60_000;
export const setupQuestionRoundLimit = 8;

export const requiredConfiguration = [
  ".kabiro/actor-template.json",
  ".kabiro/system.json",
  ".forgejo/workflows/kabiro-verification.yml",
];
export const configurationPath = (path: string) => setupFile.shape.path.safeParse(path).success;

const recovery = {
  required:
    "The proposal omitted required configuration. Retry to request all missing files. Answers and source are unchanged.",
} as const;

export class SetupConfigurationError extends Error {
  readonly recovery: string;
  constructor(kind: keyof typeof recovery, message: string) {
    super(message);
    this.name = "SetupConfigurationError";
    this.recovery = recovery[kind];
  }
}

export function setupConfigurationFeedback(failure: string | null) {
  return Object.values(recovery).some((message) => message === failure)
    ? (failure ?? undefined)
    : undefined;
}

function projectTemplate(content: string) {
  const template = parseSubstrateProjectTemplate(content);
  if (
    template.containers.some((container) =>
      container.env?.some(({ value }) => /\$\{|\$\(/.test(value)),
    )
  )
    throw new Error(
      `Project ActorTemplate environment values are literals; \${...} and $(...) interpolation is not supported. Configure Project Environments or use literal values.`,
    );
}

export async function readRequiredEnvironmentVariables(
  configuration: string,
  read: (path: string) => Promise<string>,
): Promise<string[]> {
  if (
    !configuration ||
    configuration.length > 500 ||
    /[$\\:%?#]/.test(configuration) ||
    [...configuration].some(
      (character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127,
    ) ||
    configuration.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error(
      "Required environment discovery needs a fixed repository-relative ActorTemplate path",
    );
  const content = await read(configuration);
  if (Buffer.byteLength(content) > 64_000)
    throw new Error("Required environment configuration exceeds its size bound");
  projectTemplate(content);
  // Native environment values are literal. Project Environments supplies credentials;
  // repository files never declare substitutions or additional files to discover.
  return [];
}

function yaml(content: string) {
  const value = parseDocument(content, { uniqueKeys: true });
  if (value.errors.length) throw new Error("Configuration is invalid YAML");
  return value.toJS({ maxAliasCount: 20 });
}
function workflow(content: string) {
  const value = z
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
    .loose()
    .parse(yaml(content));
  const pullRequest =
    typeof value.on === "string"
      ? true
      : Array.isArray(value.on)
        ? value.on.includes("pull_request")
        : "pull_request" in value.on;
  if (!pullRequest || Object.keys(value.jobs).length !== 1)
    throw new Error("Verification needs one assigned runner job on pull requests");
}
export function validateConfiguration(
  files: readonly { path: string; content: string }[],
  _paths: readonly string[],
) {
  for (const file of setupInspectionOutput.shape.files.parse(files)) {
    if (file.path === ".kabiro/actor-template.json") projectTemplate(file.content);
    if (file.path === ".kabiro/system.json") parseSystemContract(file.content);
    if (file.path === ".forgejo/workflows/kabiro-verification.yml") workflow(file.content);
  }
}
export function validateSetupProposal(
  output: SetupInspectionOutput,
  existingPaths: readonly string[],
) {
  setupInspectionOutput.parse(output);
  const paths = output.files.map((file) => file.path);
  if (new Set(paths).size !== paths.length || paths.some((path) => existingPaths.includes(path)))
    throw new Error("Setup cannot overwrite existing files");
  if (output.questions.length && output.files.length)
    throw new Error("Resolve open questions before proposing configuration files");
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
  agents: {
    frameworks: string[];
    files: string[];
    mcpConfigs: string[];
  };
  envTemplates: string[];
  recommendations: string[];
};

const RUNTIME_DETECTORS: ReadonlyArray<readonly [string, (base: string) => boolean]> = [
  ["node", (b) => b === "package.json"],
  ["bun", (b) => b === "bun.lock" || b === "bun.lockb" || b === "bunfig.toml"],
  ["python", (b) => b === "pyproject.toml" || b === "requirements.txt" || b === "uv.lock"],
  ["go", (b) => b === "go.mod"],
  ["rust", (b) => b === "cargo.toml"],
  ["java", (b) => b === "pom.xml" || b === "build.gradle" || b === "build.gradle.kts"],
  ["docker", (b) => b === "dockerfile" || b.startsWith("dockerfile.")],
  ["mise", (b) => b === "mise.toml"],
];

const PLATFORM_CONFIG_FILES = new Set([
  "fly.toml",
  "wrangler.toml",
  "wrangler.jsonc",
  "vercel.json",
  "render.yaml",
]);

function buildAdoptionRecommendations(input: {
  missingFactory: string[];
  ciFiles: string[];
  iac: RepositoryAdoptionReport["iac"];
  agents: RepositoryAdoptionReport["agents"];
  envTemplates: string[];
}): string[] {
  const recommendations: string[] = [];
  if (input.missingFactory.length > 0) {
    recommendations.push(
      `Add missing Kabiro Factory files (${input.missingFactory.join(", ")}) and validate them via setup({ action: "validate" }).`,
    );
  }
  const hasGitHubCI = input.ciFiles.some((f) => f.startsWith(".github/workflows/"));
  if (hasGitHubCI && input.missingFactory.includes(".forgejo/workflows/kabiro-verification.yml")) {
    recommendations.push(
      "Translate existing CI test/lint checks into .forgejo/workflows/kabiro-verification.yml (runs-on: kabiro-verification).",
    );
  }
  if (input.iac.pulumi.length > 0) {
    recommendations.push(
      `Existing Pulumi IaC detected (${input.iac.pulumi.slice(0, 3).join(", ")}). Connect a Deploy Target pointing to this Pulumi folder.`,
    );
  } else if (
    input.iac.terraform.length > 0 ||
    input.iac.kubernetes.length > 0 ||
    input.iac.compose.length > 0 ||
    input.iac.platformConfig.length > 0
  ) {
    recommendations.push(
      'Existing infrastructure/hosting config detected. Use deploy({ action: "scaffold" }) or migrate into a Pulumi TypeScript folder (infra/) for Kabiro plan/promote workflows.',
    );
  }
  if (input.agents.files.length > 0 || input.agents.mcpConfigs.length > 0) {
    recommendations.push(
      'Existing AI agent/workflow files detected. Register or sync them into Agents Studio via agents({ action: "syncRepo" }) or agents({ action: "upsertAgent" }).',
    );
  }
  if (input.envTemplates.length > 0) {
    recommendations.push(
      `Environment template detected (${input.envTemplates.slice(0, 3).join(", ")}). Configure secrets in Kabiro Project Environments instead of committing credentials.`,
    );
  }
  return recommendations;
}

function classifyAdoptionPath(
  path: string,
  acc: {
    runtimes: Set<string>;
    ciFiles: string[];
    iac: RepositoryAdoptionReport["iac"];
    agentFrameworks: Set<string>;
    agentFiles: string[];
    mcpConfigs: string[];
    envTemplates: string[];
  },
) {
  const lower = path.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  for (const [name, match] of RUNTIME_DETECTORS) if (match(base)) acc.runtimes.add(name);
  if (
    lower.startsWith(".github/workflows/") ||
    lower.startsWith(".forgejo/workflows/") ||
    base === ".gitlab-ci.yml" ||
    base === "makefile"
  )
    acc.ciFiles.push(path);
  if (base === "pulumi.yaml" || base === "pulumi.yml") acc.iac.pulumi.push(path);
  else if (lower.endsWith(".tf") || lower.endsWith(".tfvars")) acc.iac.terraform.push(path);
  else if (base === "chart.yaml" || /^(?:k8s|kubernetes|manifests|deploy\/k8s)\//.test(lower))
    acc.iac.kubernetes.push(path);
  else if (/^(?:docker-)?compose\.ya?ml$/.test(base)) acc.iac.compose.push(path);
  else if (PLATFORM_CONFIG_FILES.has(base)) acc.iac.platformConfig.push(path);
  if (base === ".mcp.json" || base === "mcp.json") acc.mcpConfigs.push(path);
  if (base === "langgraph.json") {
    acc.agentFrameworks.add("langgraph");
    acc.agentFiles.push(path);
  } else if (/(?:^|\/)mastra\//.test(lower)) {
    acc.agentFrameworks.add("mastra");
    acc.agentFiles.push(path);
  } else if (/(?:^|\/)(?:agents|workflows|prompts|evals)\//.test(lower)) acc.agentFiles.push(path);
  if (/^\.env\.(?:example|sample|template)$/.test(base)) acc.envTemplates.push(path);
}

export function scanRepositoryAdoption(rawPaths: readonly string[]): RepositoryAdoptionReport {
  const normalized = [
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
  const presentFactory = requiredConfiguration.filter((req) => normalized.includes(req));
  const missingFactory = requiredConfiguration.filter((req) => !normalized.includes(req));

  const acc = {
    runtimes: new Set<string>(),
    ciFiles: [] as string[],
    iac: {
      pulumi: [] as string[],
      terraform: [] as string[],
      kubernetes: [] as string[],
      compose: [] as string[],
      platformConfig: [] as string[],
    },
    agentFrameworks: new Set<string>(),
    agentFiles: [] as string[],
    mcpConfigs: [] as string[],
    envTemplates: [] as string[],
  };

  for (const path of normalized) classifyAdoptionPath(path, acc);

  const boundedIac = {
    pulumi: acc.iac.pulumi.slice(0, 10),
    terraform: acc.iac.terraform.slice(0, 20),
    kubernetes: acc.iac.kubernetes.slice(0, 20),
    compose: acc.iac.compose.slice(0, 10),
    platformConfig: acc.iac.platformConfig.slice(0, 10),
  };
  const agents = {
    frameworks: [...acc.agentFrameworks].sort(),
    files: acc.agentFiles.slice(0, 25),
    mcpConfigs: acc.mcpConfigs.slice(0, 10),
  };
  return {
    ready: missingFactory.length === 0,
    factoryFiles: { present: presentFactory, missing: missingFactory },
    runtimes: [...acc.runtimes].sort(),
    ciFiles: acc.ciFiles.slice(0, 20),
    iac: boundedIac,
    agents,
    envTemplates: acc.envTemplates.slice(0, 10),
    recommendations: buildAdoptionRecommendations({
      missingFactory,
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
