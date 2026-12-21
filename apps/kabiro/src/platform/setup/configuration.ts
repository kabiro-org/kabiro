import { parseDocument } from "yaml";
import { z } from "zod";
import { isReservedEnvName, setupFile } from "#domain/project";
import { parseSystemContract, type SystemContract } from "#domain/system-contract";
import { detectRepoDeliveryArtifacts, type SystemDeliveryArtifact } from "#domain/system-topology";
import {
  parseSubstrateProjectTemplate,
  SubstrateProjectTemplateError,
} from "../../coding/runtime/substrate-project-template";
import imagePins from "../../../../../deploy/helm/kabiro/image-pins.json";

export const requiredConfiguration = [
  ".kabiro/actor-template.json",
  ".kabiro/system.json",
  ".forgejo/workflows/kabiro-verification.yml",
];
export const configurationPath = (path: string) => setupFile.shape.path.safeParse(path).success;

export class SetupConfigurationError extends Error {
  constructor(
    readonly kind: "required" | "workflow" | "proposal",
    message: string,
  ) {
    super(message);
    this.name = "SetupConfigurationError";
  }
}

function validateActorTemplate(content: string) {
  if (
    parseSubstrateProjectTemplate(content).containers.some((c) =>
      c.env?.some(({ value }) => /\$\{|\$\(/.test(value)),
    )
  )
    throw new SubstrateProjectTemplateError(
      `Project ActorTemplate environment values are literals; \${...} and $(...) interpolation is not supported. Configure Project Environments or use literal values.`,
    );
}

export async function validateRepositoryActorTemplate(
  configuration: string,
  read: (path: string) => Promise<string>,
): Promise<void> {
  if (
    !configuration ||
    configuration.length > 500 ||
    /[$\\:%?#]/.test(configuration) ||
    [...configuration].some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127) ||
    configuration.split("/").some((p) => !p || p === "." || p === "..")
  )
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

const normalizePaths = (raw: readonly string[]) => [
  ...new Set(
    raw
      .map((p) =>
        p
          .replace(/\\/g, "/")
          .replace(/^(?:\.\/|\/)+/, "")
          .trim(),
      )
      .filter(Boolean),
  ),
];

function detectRuntimes(paths: readonly string[]) {
  const runtimes = new Set<string>();
  for (const path of paths) {
    const base = path.toLowerCase().split("/").pop() ?? path.toLowerCase();
    for (const [name, re] of RUNTIME_RULES) if (re.test(base)) runtimes.add(name);
  }
  return [...runtimes].sort();
}

export function scanRepositoryAdoption(rawPaths: readonly string[]): RepositoryAdoptionReport {
  const paths = normalizePaths(rawPaths);
  const pathSet = new Set(paths);
  const present = requiredConfiguration.filter((r) => pathSet.has(r));
  const missing = requiredConfiguration.filter((r) => !pathSet.has(r));
  const envTemplates = paths
    .filter((p) => /^\.env\.(?:example|sample|template)$/i.test(p.split("/").pop() ?? p))
    .slice(0, 10);
  const deliveryArtifacts = detectRepoDeliveryArtifacts(paths);
  return {
    ready: missing.length === 0,
    factoryFiles: { present, missing },
    runtimes: detectRuntimes(paths),
    deliveryArtifacts,
    envTemplates,
    recommendations: [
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

type DetectedStack = "node-pnpm" | "node-bun" | "node-npm" | "python" | "go" | "dotnet";
type SetupProposalFile = { path: string; content: string; action: "create" | "keep" };
type SetupEnvHint = { name: string; defaultValue: string; secretLike: boolean };
export type SetupProposal = {
  stack: DetectedStack;
  stackLabel: string;
  workImage: string;
  envHints: string[];
  envVars: SetupEnvHint[];
  apps: Array<{ id: string; label: string; port: number }>;
  files: SetupProposalFile[];
  missingFiles: string[];
};

const PINS = imagePins as Record<string, string>;
const SECRET_ENV = /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE)(?:_|$)/i;
const pin = (name: string) => {
  const value = PINS[name];
  if (!value) throw new Error(`Missing pinned image "${name}" in image-pins.json`);
  return value;
};

function detectNode(
  pkg: { engines?: { node?: string } } | null,
  files: Record<string, string | undefined>,
) {
  for (const raw of [
    files[".nvmrc"],
    files[".node-version"],
    files["mise.toml"]?.match(/^\s*node\s*=\s*["']?([^"'\s#]+)/m)?.[1],
    pkg?.engines?.node,
  ]) {
    const major = Number(raw?.match(/(?:^|[^0-9])v?(\d{2})(?:\.\d+)?/)?.[1]);
    if (!Number.isInteger(major)) continue;
    if (major <= 22) return { image: pin("node22Work"), major: 22 };
    if (major <= 24) return { image: pin("node24Work"), major: 24 };
    break;
  }
  return { image: pin("nodeWork"), major: 26 };
}

function detectStack(
  filePaths: readonly string[],
  pkg: { engines?: { node?: string }; scripts?: Record<string, string> } | null,
  files: Record<string, string | undefined>,
) {
  const paths = new Set(normalizePaths(filePaths));
  const rts = new Set(detectRuntimes([...paths]));
  const script = pkg?.scripts && !pkg.scripts["dev"] && pkg.scripts["start"] ? "start" : "dev";
  const make = (
    stack: DetectedStack,
    label: string,
    image: string,
    id: string,
    appLabel: string,
    command: string[],
    port: number,
    verifyRun: string,
  ) => ({
    stack,
    label,
    image,
    app: {
      id,
      label: appLabel,
      command,
      port,
      healthPath: "/",
    } satisfies SystemContract["apps"][number],
    verifyRun,
  });
  const node = (stack: DetectedStack, pm: string, n = detectNode(pkg, files)) =>
    make(
      stack,
      `Node ${n.major} (${pm})`,
      n.image,
      "web",
      "Web app",
      [pm, "run", script],
      3000,
      `${pm} test`,
    );
  if (paths.has("pnpm-lock.yaml") || paths.has("pnpm-workspace.yaml"))
    return node("node-pnpm", "pnpm");
  if (paths.has("bun.lock") || paths.has("bun.lockb"))
    return make(
      "node-bun",
      "Bun",
      pin("bunWork"),
      "web",
      "Web app",
      ["bun", "run", script],
      3000,
      "bun test",
    );
  if (rts.has("node")) return node("node-npm", "npm");
  if (rts.has("go"))
    return make(
      "go",
      "Go",
      pin("goWork"),
      "app",
      "Go service",
      ["go", "run", "."],
      8080,
      "go test ./...",
    );
  if (rts.has("dotnet"))
    return make(
      "dotnet",
      ".NET / C#",
      pin("dotnetWork"),
      "app",
      ".NET app",
      ["dotnet", "run"],
      5000,
      "dotnet test",
    );
  if (rts.has("python"))
    return make(
      "python",
      "Python",
      pin("pythonWork"),
      "app",
      "Python app",
      ["python3", "-m", "http.server", "8000"],
      8000,
      "pytest",
    );
  return make(
    "node-npm",
    "Node.js",
    pin("nodeWork"),
    "web",
    "Web app",
    ["npm", "run", "dev"],
    3000,
    "true",
  );
}

function parseEnvVars(envExample: string | undefined): SetupEnvHint[] {
  if (!envExample) return [];
  const byName = new Map<string, SetupEnvHint>();
  for (const line of envExample.split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Z][A-Z0-9_]{1,79})\s*=(.*)$/);
    const name = match?.[1];
    if (!name || isReservedEnvName(name) || byName.has(name)) continue;
    const raw = (match[2] ?? "").trim();
    const defaultValue = /^["'].*["']$/.test(raw) && raw[0] === raw.at(-1) ? raw.slice(1, -1) : raw;
    byName.set(name, { name, defaultValue, secretLike: SECRET_ENV.test(name) });
    if (byName.size >= 40) break;
  }
  return [...byName.values()];
}

export function proposeRepositorySetup(input: {
  filePaths: readonly string[];
  existingFiles: Readonly<Record<string, string | undefined>>;
}): SetupProposal {
  let rootPkg: { engines?: { node?: string }; scripts?: Record<string, string> } | null = null;
  try {
    const parsed = input.existingFiles["package.json"]
      ? JSON.parse(input.existingFiles["package.json"])
      : null;
    rootPkg = parsed && typeof parsed === "object" ? parsed : null;
  } catch {}
  const d = detectStack(input.filePaths, rootPkg, input.existingFiles);
  const generated: Array<readonly [string, string]> = [
    [
      ".kabiro/actor-template.json",
      `${JSON.stringify({ containers: [{ name: "work", image: d.image, volumeMounts: [{ name: "source", mountPath: "/workspace" }] }], volumes: [{ name: "source", durableDir: {} }] }, null, 2)}\n`,
    ],
    [
      ".kabiro/system.json",
      `${JSON.stringify({ version: 1, primaryApp: d.app.id, apps: [d.app] } satisfies SystemContract, null, 2)}\n`,
    ],
    [
      ".forgejo/workflows/kabiro-verification.yml",
      `name: Kabiro Verification\non:\n  pull_request:\n\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - name: Run project checks\n        working-directory: \${{ env.KABIRO_CHECKOUT_ROOT }}\n        run: ${JSON.stringify(d.verifyRun)}\n`,
    ],
  ];
  const files: SetupProposalFile[] = generated.map(([path, fallback]) => {
    const existing = input.existingFiles[path];
    const keep = Boolean(existing && validateAdoptionFiles([{ path, content: existing }]).valid);
    return {
      path,
      content: keep && existing ? existing : fallback,
      action: keep ? "keep" : "create",
    };
  });
  const validation = validateAdoptionFiles(files);
  if (!validation.valid)
    throw new Error(
      `Generated setup configuration failed validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
    );
  const envVars = parseEnvVars(input.existingFiles[".env.example"]);
  return {
    stack: d.stack,
    stackLabel: d.label,
    workImage: d.image,
    envHints: envVars.map((v) => v.name),
    envVars,
    apps: parseSystemContract(files[1]?.content ?? "").apps.map(({ id, label, port }) => ({
      id,
      label,
      port,
    })),
    files,
    missingFiles: files.filter((f) => f.action === "create").map((f) => f.path),
  };
}
