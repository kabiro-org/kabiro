import { parseDocument } from "yaml";
import { z } from "zod";
import { setupFile } from "#domain/project";
import {
  parseSystemContract,
  SYSTEM_CONTRACT_PATH,
  SystemContractError,
} from "#domain/system-contract";
import { detectRepoDeliveryArtifacts, type SystemDeliveryArtifact } from "#domain/system-topology";

export const requiredConfiguration = [
  SYSTEM_CONTRACT_PATH,
  ".forgejo/workflows/kabiro-verification.yml",
];

export class SetupConfigurationError extends Error {
  constructor(
    readonly kind: "required" | "workflow" | "proposal",
    message: string,
  ) {
    super(message);
    this.name = "SetupConfigurationError";
  }
}

function validateSystemFile(content: string) {
  const parsed = parseSystemContract(content);
  if (parsed.runtime?.containers.some((c) => c.env?.some(({ value }) => /\$\{|\$\(/.test(value))))
    throw new SystemContractError(
      `Project runtime environment values are literals; \${...} and $(...) interpolation is not supported. Configure Project Environments or use literal values.`,
    );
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
    if (file.path === SYSTEM_CONTRACT_PATH) validateSystemFile(file.content);
    else if (file.path === ".forgejo/workflows/kabiro-verification.yml")
      validateWorkflow(file.content);
  }
}

export function validateAdoptionFiles(files: readonly { path: string; content: string }[]) {
  const errors: Array<{ path: string; message: string }> = [];
  const seen = new Set<string>();
  for (const { path, content } of files) {
    if (seen.has(path)) {
      errors.push({ path, message: "Duplicate file path in validation batch" });
      continue;
    }
    seen.add(path);
    try {
      validateConfiguration([{ path, content }]);
    } catch (cause) {
      errors.push({
        path,
        message: cause instanceof Error ? cause.message : "Invalid configuration file",
      });
    }
  }
  return { valid: errors.length === 0, errors };
}

export type RepositoryAdoptionReport = {
  detectedLanguages: string[];
  recommendedLanguageServers: Array<{
    language: string;
    server: string;
    source: "bundled" | "work-image";
    installHint?: string;
  }>;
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
  ["dotnet", /\.(?:csproj|sln)$/],
  ["mise", /^mise\.toml$/],
];

const LANGUAGE_RULES: ReadonlyArray<readonly [string, RegExp, string, "bundled" | "work-image"]> = [
  ["typescript", /\.(?:[cm]?[jt]sx?)$|^package\.json$/, "typescript-language-server", "bundled"],
  [
    "python",
    /\.(?:py|pyi)$|^(?:pyproject\.toml|requirements\.txt|uv\.lock)$/,
    "pyright",
    "bundled",
  ],
  ["go", /\.go$|^go\.mod$/, "gopls", "work-image"],
  ["rust", /\.rs$|^cargo\.toml$/, "rust-analyzer", "work-image"],
  ["java", /\.java$|^pom\.xml$|^build\.gradle$/, "jdtls", "work-image"],
  ["csharp", /\.(?:cs|csx|csproj|sln)$/, "csharp-ls", "work-image"],
  ["cpp", /\.(?:c|h|cpp|cc|cxx|hpp|hh|hxx)$|^cmakelists\.txt$/, "clangd", "work-image"],
  ["kotlin", /\.(?:kt|kts)$/, "kotlin-language-server", "work-image"],
  ["terraform", /\.(?:tf|tfvars|hcl)$/, "terraform-ls serve", "work-image"],
  ["yaml", /\.ya?ml$/, "yaml-language-server", "bundled"],
  ["json", /\.jsonc?$/, "vscode-json-language-server", "bundled"],
  ["html", /\.html?$/, "vscode-html-language-server", "bundled"],
  ["css", /\.(?:css|scss|less)$/, "vscode-css-language-server", "bundled"],
  [
    "shell",
    /\.(?:sh|bash|zsh)$|^\.(?:bashrc|zshrc|profile)$/,
    "bash-language-server start",
    "bundled",
  ],
  ["vue", /\.vue$/, "vue-language-server", "bundled"],
  ["svelte", /\.svelte$|^svelte\.config\./, "svelteserver", "bundled"],
  ["astro", /\.astro$|^astro\.config\./, "astro-ls", "bundled"],
  ["php", /\.php$|^composer\.json$/, "intelephense --stdio", "work-image"],
  ["ruby", /\.(?:rb|rake|gemspec)$|^(?:gemfile|rakefile)$/, "ruby-lsp", "work-image"],
  ["sql", /\.sql$/, "sqls", "work-image"],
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
  const pathSet = new Set(paths);
  const present = requiredConfiguration.filter((r) => pathSet.has(r));
  const missing = requiredConfiguration.filter((r) => !pathSet.has(r));
  const runtimes = new Set<string>();
  for (const path of paths) {
    const base = path.toLowerCase().split("/").pop() ?? path.toLowerCase();
    for (const [name, re] of RUNTIME_RULES) if (re.test(base)) runtimes.add(name);
  }
  const envTemplates = paths
    .filter((p) => /^\.env\.(?:example|sample|template)$/i.test(p.split("/").pop() ?? p))
    .slice(0, 10);
  const deliveryArtifacts = detectRepoDeliveryArtifacts(paths);
  const recommendedLanguageServers = LANGUAGE_RULES.filter(([, rule]) =>
    paths.some((path) => rule.test(path.toLowerCase().split("/").pop() ?? "")),
  ).map(([language, , server, source]) => ({
    language,
    server,
    source,
    ...(source === "work-image"
      ? {
          installHint: `Pre-bake ${server.split(" ")[0]} and its required toolchain in the work container image; expose it on PATH.`,
        }
      : {}),
  }));
  return {
    detectedLanguages: recommendedLanguageServers.map(({ language }) => language).sort(),
    recommendedLanguageServers,
    ready: missing.length === 0,
    factoryFiles: { present, missing },
    runtimes: [...runtimes].sort(),
    deliveryArtifacts,
    envTemplates,
    recommendations: [
      ...recommendedLanguageServers.map(({ language, server, source, installHint }) =>
        source === "bundled"
          ? `${language}: ${server} is bundled in Kabiro language-tools and auto-activates when a file is opened; no cold-boot downloads are needed.`
          : `${language}: ${installHint} ${server} auto-activates from PATH. Use languageServers in .kabiro/system.json for a custom command, extensions, or to disable a server; Browser IDE and coding agents honor the same overrides.`,
      ),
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
      ...(envTemplates.length
        ? [
            `Environment template detected (${envTemplates.slice(0, 3).join(", ")}). Configure secrets in Kabiro Project Environments instead of committing credentials.`,
          ]
        : []),
    ],
  };
}
