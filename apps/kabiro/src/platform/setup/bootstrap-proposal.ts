import { isReservedEnvName } from "#domain/project";
import { parseSystemContract, type SystemContract } from "#domain/system-contract";
import imagePins from "../../../../../deploy/helm/kabiro/image-pins.json";
import { validateAdoptionFiles } from "./configuration";

type DetectedStack = "node-pnpm" | "node-bun" | "node-npm" | "python" | "go" | "dotnet";
type PackageManifest = { engines?: { node?: string }; scripts?: Record<string, string> };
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
const jsonFile = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function pin(name: string): string {
  const value = PINS[name];
  if (!value) throw new Error(`Missing pinned image "${name}" in image-pins.json`);
  return value;
}

function detectNode(
  pkg: PackageManifest | null,
  files: Readonly<Record<string, string | undefined>>,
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

type StackSpec = {
  stack: DetectedStack;
  label: string;
  image: string;
  app: SystemContract["apps"][number];
  verifyRun: string;
};

const stackSpec = (
  stack: DetectedStack,
  label: string,
  image: string,
  app: [id: string, label: string, command: string[], port: number],
  verifyRun: string,
): StackSpec => ({
  stack,
  label,
  image,
  app: { id: app[0], label: app[1], command: app[2], port: app[3], healthPath: "/" },
  verifyRun,
});

function detectStack(
  paths: ReadonlySet<string>,
  pkg: PackageManifest | null,
  files: Readonly<Record<string, string | undefined>>,
): StackSpec {
  const script = pkg?.scripts && !pkg.scripts["dev"] && pkg.scripts["start"] ? "start" : "dev";
  const node = (stack: DetectedStack, pm: string, n = detectNode(pkg, files)) =>
    stackSpec(
      stack,
      `Node ${n.major} (${pm})`,
      n.image,
      ["web", "Web app", [pm, "run", script], 3000],
      `${pm} test`,
    );
  if (paths.has("pnpm-lock.yaml") || paths.has("pnpm-workspace.yaml"))
    return node("node-pnpm", "pnpm");
  if (paths.has("bun.lock") || paths.has("bun.lockb"))
    return stackSpec(
      "node-bun",
      "Bun",
      pin("bunWork"),
      ["web", "Web app", ["bun", "run", script], 3000],
      "bun test",
    );
  if (paths.has("package.json")) return node("node-npm", "npm");
  if (paths.has("go.mod"))
    return stackSpec(
      "go",
      "Go",
      pin("goWork"),
      ["app", "Go service", ["go", "run", "."], 8080],
      "go test ./...",
    );
  if ([...paths].some((p) => p.endsWith(".csproj") || p.endsWith(".sln")))
    return stackSpec(
      "dotnet",
      ".NET / C#",
      pin("dotnetWork"),
      ["app", ".NET app", ["dotnet", "run"], 5000],
      "dotnet test",
    );
  if (paths.has("pyproject.toml") || paths.has("requirements.txt"))
    return stackSpec(
      "python",
      "Python",
      pin("pythonWork"),
      ["app", "Python app", ["python3", "-m", "http.server", "8000"], 8000],
      "pytest",
    );
  return stackSpec(
    "node-npm",
    "Node.js",
    pin("nodeWork"),
    ["web", "Web app", ["npm", "run", "dev"], 3000],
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
  let rootPkg: PackageManifest | null = null;
  try {
    const parsed = input.existingFiles["package.json"]
      ? (JSON.parse(input.existingFiles["package.json"]) as unknown)
      : null;
    rootPkg = parsed && typeof parsed === "object" ? (parsed as PackageManifest) : null;
  } catch {
    rootPkg = null;
  }
  const detected = detectStack(new Set(input.filePaths), rootPkg, input.existingFiles);
  const generated: Array<readonly [string, string]> = [
    [
      ".kabiro/actor-template.json",
      jsonFile({
        containers: [
          {
            name: "work",
            image: detected.image,
            volumeMounts: [{ name: "source", mountPath: "/workspace" }],
          },
        ],
        volumes: [{ name: "source", durableDir: {} }],
      }),
    ],
    [
      ".kabiro/system.json",
      jsonFile({
        version: 1,
        primaryApp: detected.app.id,
        apps: [detected.app],
      } satisfies SystemContract),
    ],
    [
      ".forgejo/workflows/kabiro-verification.yml",
      `name: Kabiro Verification\non:\n  pull_request:\n\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - name: Run project checks\n        working-directory: \${{ env.KABIRO_CHECKOUT_ROOT }}\n        run: ${JSON.stringify(detected.verifyRun)}\n`,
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
  const validation = validateAdoptionFiles(files.map(({ path, content }) => ({ path, content })));
  if (!validation.valid)
    throw new Error(
      `Generated setup configuration failed validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
    );
  const envVars = parseEnvVars(input.existingFiles[".env.example"]);
  return {
    stack: detected.stack,
    stackLabel: detected.label,
    workImage: detected.image,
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
