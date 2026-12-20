import { parseDocument } from "yaml";
import { z } from "zod";
import { setupFile } from "#domain/project";
import { parseSystemContract } from "#domain/system-contract";
import {
  detectRepoDeliveryArtifacts,
  type SystemDeliveryArtifact,
} from "#domain/system-topology-discovery";
import {
  parseSubstrateProjectTemplate,
  SubstrateProjectTemplateError,
} from "#runtime-kubernetes/substrate-project-template";

export const requiredConfiguration = [
  ".kabiro/actor-template.json",
  ".kabiro/system.json",
  ".forgejo/workflows/kabiro-verification.yml",
];
export const configurationPath = (path: string) => setupFile.shape.path.safeParse(path).success;

export class SetupConfigurationError extends Error {
  readonly kind: "required" | "workflow" | "proposal";
  constructor(kind: "required" | "workflow" | "proposal", message: string) {
    super(message);
    this.name = "SetupConfigurationError";
    this.kind = kind;
  }
}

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
  const unsafe =
    !configuration ||
    configuration.length > 500 ||
    /[$\\:%?#]/.test(configuration) ||
    [...configuration].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127) ||
    configuration.split("/").some((part) => !part || part === "." || part === "..");
  if (unsafe)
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
          "runs-on": z.union([
            z.literal("kabiro-verification"),
            z
              .array(z.string().min(1))
              .min(1)
              .refine((l) => l.includes("kabiro-verification"), {
                message: 'runs-on must include "kabiro-verification"',
              }),
          ]),
          steps: z
            .array(
              z.union([
                z.object({ run: z.string().min(1) }).loose(),
                z.object({ uses: z.string().min(1) }).loose(),
              ]),
            )
            .min(1),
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
    const loc = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new SetupConfigurationError(
      "workflow",
      `Verification workflow is invalid${loc}: ${issue?.message ?? "schema validation failed"}`,
    );
  }
  const { on, jobs } = parsed.data;
  const onPR =
    typeof on === "string" ||
    (Array.isArray(on) ? on.includes("pull_request") : "pull_request" in on);
  if (!onPR || Object.keys(jobs).length !== 1)
    throw new SetupConfigurationError(
      "workflow",
      "Verification needs one assigned runner job on pull requests",
    );
}

const setupFilesList = z.array(setupFile).max(6);

export function validateConfiguration(files: readonly { path: string; content: string }[]) {
  for (const file of setupFilesList.parse(files)) {
    if (file.path === ".kabiro/actor-template.json") validateActorTemplate(file.content);
    else if (file.path === ".kabiro/system.json") parseSystemContract(file.content);
    else if (file.path === ".forgejo/workflows/kabiro-verification.yml")
      validateWorkflow(file.content);
  }
}

export type RepositoryAdoptionReport = {
  ready: boolean;
  factoryFiles: { present: string[]; missing: string[] };
  runtimes: string[];
  deliveryArtifacts: SystemDeliveryArtifact[];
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
  ["mise", /^mise\.toml$/],
];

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
  const present = requiredConfiguration.filter((r) => paths.includes(r));
  const missing = requiredConfiguration.filter((r) => !paths.includes(r));
  const runtimes = new Set<string>();
  const envTemplates: string[] = [];
  for (const path of paths) {
    const base = path.toLowerCase().split("/").pop() ?? path.toLowerCase();
    for (const [name, pattern] of RUNTIME_RULES) if (pattern.test(base)) runtimes.add(name);
    if (/^\.env\.(?:example|sample|template)$/.test(base)) envTemplates.push(path);
  }
  const deliveryArtifacts = detectRepoDeliveryArtifacts(paths);
  const boundedEnv = envTemplates.slice(0, 10);
  const recommendations = [
    ...(missing.length
      ? [
          `Add missing Kabiro Factory files (${missing.join(", ")}) via Kabiro's Orchestrator and validate them with setup({ action: "validate" }).`,
        ]
      : []),
    ...(deliveryArtifacts.some((a) => a.tool === "GitHub Actions") &&
    missing.includes(".forgejo/workflows/kabiro-verification.yml")
      ? [
          "Translate existing CI test/lint checks into .forgejo/workflows/kabiro-verification.yml (runs-on: kabiro-verification).",
        ]
      : []),
    ...(deliveryArtifacts.some(
      (a) => a.kind === "iac" || a.kind === "hosting" || a.kind === "compose",
    )
      ? [
          "Existing infrastructure/hosting config detected. Author production IaC and CI/CD delivery workflows through Kabiro's Orchestrator for GitOps handover from immutable Releases.",
        ]
      : []),
    ...(boundedEnv.length
      ? [
          `Environment template detected (${boundedEnv.slice(0, 3).join(", ")}). Configure secrets in Kabiro Project Environments instead of committing credentials.`,
        ]
      : []),
  ];
  return {
    ready: missing.length === 0,
    factoryFiles: { present, missing },
    runtimes: [...runtimes].sort(),
    deliveryArtifacts,
    envTemplates: boundedEnv,
    recommendations,
  };
}

export function validateAdoptionFiles(files: readonly { path: string; content: string }[]) {
  const errors: Array<{ path: string; message: string }> = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) {
      errors.push({ path: file.path, message: "Duplicate file path in validation batch" });
      continue;
    }
    seen.add(file.path);
    try {
      validateConfiguration([file]);
    } catch (cause) {
      errors.push({
        path: file.path,
        message: cause instanceof Error ? cause.message : "Invalid configuration file",
      });
    }
  }
  return { valid: errors.length === 0, errors };
}
