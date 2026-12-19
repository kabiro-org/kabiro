import { parse as parseYAML } from "yaml";
import { parseSystemContract, type SystemContract } from "#domain/system-contract";
import imagePins from "../../../../../deploy/helm/kabiro/image-pins.json";
import { validateAdoptionFiles } from "./configuration";

type DetectedStack = "node-pnpm" | "node-bun" | "node-npm" | "python" | "go" | "dotnet";

type PackageManifest = {
  name?: string;
  packageManager?: string;
  engines?: { node?: string };
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

type SetupProposalFile = {
  path: string;
  content: string;
  action: "create" | "keep";
};

type SetupEnvHint = {
  name: string;
  defaultValue: string;
  secretLike: boolean;
};

export type SetupProposal = {
  stack: DetectedStack;
  stackLabel: string;
  workImage: string;
  services: Array<{ name: string; image: string; port: number }>;
  envHints: string[];
  envVars: SetupEnvHint[];
  apps: Array<{ id: string; label: string; port: number }>;
  files: SetupProposalFile[];
  optionalWorkImageFiles?: SetupProposalFile[] | undefined;
  missingFiles: string[];
};

const PINS = imagePins as Record<string, string>;
function requirePin(name: string): string {
  const value = PINS[name];
  if (!value) throw new Error(`Missing pinned image "${name}" in image-pins.json`);
  return value;
}

function parsePackageJson(raw: string | undefined): PackageManifest | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as PackageManifest) : null;
  } catch {
    return null;
  }
}

function hasDependency(pkg: PackageManifest | null, name: string): boolean {
  return Boolean(pkg?.dependencies?.[name] || pkg?.devDependencies?.[name]);
}

function extractPortHint(script: string | undefined, fallback: number): number {
  if (!script) return fallback;
  const match = script.match(/(?:--port(?:=|\s+)|-p\s+|PORT=)(\d{4,5})\b/);
  const parsed = match?.[1] ? Number(match[1]) : NaN;
  return Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65_535 ? parsed : fallback;
}

const RESERVED_APP_IDS = new Set(["agent", "ide", "terminal", "verification"]);

function buildNodeSubApp(
  runner: "pnpm" | "bun" | "npm",
  filePath: string,
  raw: string | undefined,
  existingIds: ReadonlySet<string>,
  usedPorts: Set<number>,
  nextPort: () => number,
  autoStart: boolean | undefined,
): SystemContract["apps"][number] | null {
  const m = filePath.match(/^apps\/([a-z][a-z0-9-]{0,30})\/package\.json$/);
  if (!m?.[1]) return null;
  const rawDir = m[1];
  const baseId = RESERVED_APP_IDS.has(rawDir) ? `${rawDir}-app` : rawDir;
  const subId = baseId.slice(0, 27).replace(/-+$/, "");
  if (!subId || existingIds.has(subId)) return null;
  const subPkg = parsePackageJson(raw);
  const scriptName = subPkg?.scripts?.["dev"] ? "dev" : subPkg?.scripts?.["start"] ? "start" : null;
  if (!scriptName) return null;
  const fallback = nextPort();
  const hinted = extractPortHint(subPkg?.scripts?.[scriptName], fallback);
  const port = usedPorts.has(hinted) ? fallback : hinted;
  usedPorts.add(port);
  const pkgFilter = subPkg?.name || rawDir;
  const command =
    runner === "pnpm"
      ? ["pnpm", "--filter", pkgFilter, scriptName]
      : runner === "bun"
        ? ["bun", "run", "--cwd", `apps/${rawDir}`, scriptName]
        : [runner, "run", "--workspace", `apps/${rawDir}`, scriptName];
  return {
    id: subId,
    label: rawDir
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" "),
    command,
    port,
    healthPath: rawDir.includes("api") ? "/health" : "/",
    // Keep secondary monorepo apps lazy on cold boot so multi-app repos don't
    // spawn 4+ dev servers simultaneously and exhaust sandbox memory.
    ...(autoStart === false ? { autoStart: false } : {}),
  };
}

function buildRootNodeApp(
  runner: "pnpm" | "bun" | "npm",
  rootPkg: PackageManifest | null,
): SystemContract["apps"][number] {
  if (hasDependency(rootPkg, "astro")) {
    const execCmd = runner === "pnpm" ? ["pnpm", "exec"] : runner === "bun" ? ["bunx"] : ["npx"];
    return {
      id: "web",
      label: "Website",
      command: [...execCmd, "astro", "dev", "--host", "127.0.0.1", "--port", "4321"],
      port: 4321,
      healthPath: "/",
    };
  }
  const devScript =
    rootPkg?.scripts && !rootPkg.scripts["dev"] && rootPkg.scripts["start"] ? "start" : "dev";
  const defaultPort = hasDependency(rootPkg, "vite") ? 5173 : 3000;
  const port = extractPortHint(rootPkg?.scripts?.[devScript], defaultPort);
  return {
    id: "web",
    label: "Web app",
    command: [runner, "run", devScript],
    port,
    healthPath: "/",
  };
}

function buildNodeApps(
  stack: DetectedStack,
  rootPkg: PackageManifest | null,
  existingFiles: Readonly<Record<string, string | undefined>>,
): SystemContract["apps"] {
  const runner = stack === "node-pnpm" ? "pnpm" : stack === "node-bun" ? "bun" : "npm";
  const apps: SystemContract["apps"] = [];
  const rootRunnable =
    hasDependency(rootPkg, "astro") ||
    Boolean(rootPkg?.scripts?.["dev"] || rootPkg?.scripts?.["start"]);

  const subAppPaths = Object.keys(existingFiles)
    .filter((p) => /^apps\/[a-z][a-z0-9-]{0,30}\/package\.json$/.test(p))
    .sort((a, b) => {
      if (a === "apps/web/package.json") return -1;
      if (b === "apps/web/package.json") return 1;
      return a.localeCompare(b);
    });

  if (rootRunnable || subAppPaths.length === 0) {
    apps.push(buildRootNodeApp(runner, rootPkg));
  }

  let nextFallbackPort = apps.length === 0 ? 3000 : 3001;
  const usedPorts = new Set(apps.map((a) => a.port));
  const existingIds = new Set(apps.map((a) => a.id));
  const nextPort = () => {
    while (usedPorts.has(nextFallbackPort)) nextFallbackPort++;
    return nextFallbackPort;
  };
  for (const filePath of subAppPaths) {
    if (apps.length >= 8) break;
    const app = buildNodeSubApp(
      runner,
      filePath,
      existingFiles[filePath],
      existingIds,
      usedPorts,
      nextPort,
      apps.length === 0 ? undefined : false,
    );
    if (app) {
      apps.push(app);
      existingIds.add(app.id);
    }
  }

  return apps;
}

function buildDefaultSystemContract(
  stack: DetectedStack,
  rootPkg: PackageManifest | null,
  existingFiles: Readonly<Record<string, string | undefined>>,
): SystemContract {
  const apps: SystemContract["apps"] = stack.startsWith("node-")
    ? buildNodeApps(stack, rootPkg, existingFiles)
    : stack === "go"
      ? [
          {
            id: "app",
            label: "Go service",
            command: ["go", "run", "."],
            port: 8080,
            healthPath: "/",
          },
        ]
      : stack === "dotnet"
        ? [
            {
              id: "app",
              label: ".NET app",
              command: ["dotnet", "run"],
              port: 5000,
              healthPath: "/",
            },
          ]
        : [
            {
              id: "app",
              label: "Python app",
              command: ["python3", "-m", "http.server", "8000"],
              port: 8000,
              healthPath: "/",
            },
          ];
  return {
    version: 1,
    primaryApp: apps[0]?.id ?? "web",
    apps,
  };
}

function detectNodeImage(
  pkg: PackageManifest | null,
  existingFiles: Readonly<Record<string, string | undefined>>,
): { image: string; major: number } {
  const candidates = [
    existingFiles[".nvmrc"],
    existingFiles[".node-version"],
    existingFiles["mise.toml"]?.match(/^\s*node\s*=\s*["']?([^"'\s#]+)/m)?.[1],
    pkg?.engines?.node,
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const match = raw.match(/(?:^|[^0-9])v?(\d{2})(?:\.\d+)?/);
    if (!match?.[1]) continue;
    const major = Number(match[1]);
    if (major <= 22) return { image: requirePin("node22Work"), major: 22 };
    if (major <= 24) return { image: requirePin("node24Work"), major: 24 };
    return { image: requirePin("nodeWork"), major: 26 };
  }
  return { image: requirePin("nodeWork"), major: 26 };
}

function detectPnpmSpec(pkg: PackageManifest | null, miseToml: string | undefined): string {
  const fromPkg = pkg?.packageManager?.match(/^pnpm@([0-9]+(?:\.[0-9]+){0,2})\b/)?.[1];
  if (fromPkg) return `pnpm@${fromPkg}`;
  const fromMise = miseToml?.match(/^\s*pnpm\s*=\s*["']?([0-9]+(?:\.[0-9]+){0,2})["']?/m)?.[1];
  if (fromMise) return `pnpm@${fromMise}`;
  return "pnpm@10";
}

function pnpmPrepCommand(pnpmSpec: string): string {
  // Keep caches strictly in /tmp (never durableDir) and skip in 0ms when
  // pnpm and node_modules are already present (pre-baked image or warm snapshot).
  return [
    'TOOLS_DIR="$PWD/.kabiro-tools"',
    'mkdir -p "$TOOLS_DIR/bin"',
    "([ ! -d .git ] || grep -qxF .kabiro-tools .git/info/exclude 2>/dev/null || echo .kabiro-tools >> .git/info/exclude)",
    `(command -v pnpm >/dev/null 2>&1 || [ -x "$TOOLS_DIR/bin/pnpm" ] || npm install --global --prefix "$TOOLS_DIR" --cache /tmp/npm-cache --no-audit --no-fund ${pnpmSpec})`,
    '([ -d node_modules ] || PATH="$TOOLS_DIR/bin:$PATH" PNPM_HOME="$TOOLS_DIR/bin" pnpm install --frozen-lockfile --store-dir /tmp/pnpm-store)',
  ].join("; ");
}

function detectStack(
  paths: ReadonlySet<string>,
  pkg: PackageManifest | null,
  existingFiles: Readonly<Record<string, string | undefined>>,
): {
  stack: DetectedStack;
  label: string;
  image: string;
  prepCommand?: string | undefined;
  verifyRun: string;
} {
  if (paths.has("pnpm-lock.yaml") || paths.has("pnpm-workspace.yaml")) {
    const node = detectNodeImage(pkg, existingFiles);
    const pnpmSpec = detectPnpmSpec(pkg, existingFiles["mise.toml"]);
    return {
      stack: "node-pnpm",
      label: `Node ${node.major} (${pnpmSpec})`,
      image: node.image,
      prepCommand: pnpmPrepCommand(pnpmSpec),
      verifyRun:
        "if [ -x .kabiro-tools/bin/pnpm ]; then .kabiro-tools/bin/pnpm test; else pnpm test; fi",
    };
  }
  if (paths.has("bun.lock") || paths.has("bun.lockb")) {
    return {
      stack: "node-bun",
      label: "Bun",
      image: requirePin("bunWork"),
      prepCommand:
        "[ -d node_modules ] || BUN_INSTALL_CACHE_DIR=/tmp/bun-cache bun install --frozen-lockfile",
      verifyRun: "bun test",
    };
  }
  if (paths.has("package.json")) {
    const node = detectNodeImage(pkg, existingFiles);
    return {
      stack: "node-npm",
      label: `Node ${node.major} (npm)`,
      image: node.image,
      prepCommand: paths.has("package-lock.json")
        ? "[ -d node_modules ] || npm ci --cache /tmp/npm-cache --no-audit --no-fund"
        : "[ -d node_modules ] || npm install --cache /tmp/npm-cache --no-audit --no-fund",
      verifyRun: "npm test",
    };
  }
  if (paths.has("go.mod")) {
    return {
      stack: "go",
      label: "Go",
      image: requirePin("goWork"),
      prepCommand: "GOMODCACHE=/tmp/go-mod-cache go mod download",
      verifyRun: "go test ./...",
    };
  }
  if ([...paths].some((p) => p.endsWith(".csproj") || p.endsWith(".sln"))) {
    return {
      stack: "dotnet",
      label: ".NET / C#",
      image: requirePin("dotnetWork"),
      prepCommand: "[ -d obj ] || dotnet restore --nologo",
      verifyRun: "dotnet test",
    };
  }
  if (paths.has("pyproject.toml") || paths.has("requirements.txt")) {
    const install = paths.has("requirements.txt")
      ? ".venv/bin/pip install --no-cache-dir -r requirements.txt"
      : ".venv/bin/pip install --no-cache-dir -e .";
    return {
      stack: "python",
      label: "Python",
      image: requirePin("pythonWork"),
      prepCommand: `([ ! -d .git ] || grep -qxF .venv .git/info/exclude 2>/dev/null || echo .venv >> .git/info/exclude); ([ -x .venv/bin/python ] || (python3 -m venv .venv && ${install}))`,
      verifyRun: "if [ -x .venv/bin/pytest ]; then .venv/bin/pytest; else pytest; fi",
    };
  }
  return {
    stack: "node-npm",
    label: "Node.js",
    image: requirePin("nodeWork"),
    verifyRun: "true",
  };
}

function readComposeEnvironment(rawEnv: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(rawEnv)) {
    for (const item of rawEnv) {
      if (typeof item !== "string") continue;
      const eq = item.indexOf("=");
      if (eq > 0) out[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
    }
  } else if (rawEnv && typeof rawEnv === "object") {
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        out[k] = String(v);
      }
    }
  }
  return out;
}

function resolveComposeLiteral(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  // Extract default from ${VAR:-default} / ${VAR-default}; drop unresolved ${VAR}
  // since .kabiro/actor-template.json forbids shell/variable interpolation.
  const defaultMatch = raw.match(/^\$\{[A-Za-z_][A-Za-z0-9_]*:-?([^}]*)\}$/);
  if (defaultMatch) return defaultMatch[1]?.trim() || fallback;
  if (raw.includes("${") || raw.includes("$(")) return fallback;
  return raw;
}

type DetectedComposeService = {
  name: string;
  image: string;
  port: number;
  container: Record<string, unknown>;
  volume?: Record<string, unknown>;
};

function detectComposeServices(composeText: string | undefined): DetectedComposeService[] {
  const services: DetectedComposeService[] = [];
  if (!composeText) return services;
  try {
    const parsed = parseYAML(composeText, { maxAliasCount: 20 }) as {
      services?: Record<string, { image?: unknown; environment?: unknown }>;
    };
    const entries = Object.entries(parsed?.services ?? {});
    const seen = new Set<string>();
    for (const [svcName, spec] of entries) {
      const img = typeof spec?.image === "string" ? spec.image.toLowerCase() : "";
      const lowerSvc = svcName.toLowerCase();
      if (/\b(exporter|pgadmin|backup|proxy|insight|commander)\b/.test(`${lowerSvc} ${img}`))
        continue;
      const isPostgres =
        /(^|\/)(postgres|postgis|timescaledb|pgvector)(?:[:@\s]|$)/.test(img) ||
        (!img && /^(postgres|postgresql|pg|db)$/.test(lowerSvc));
      const isValkey =
        /(^|\/)(valkey|redis)(?:[:@\s]|$)/.test(img) || (!img && /^(valkey|redis)$/.test(lowerSvc));
      if (isPostgres && !seen.has("postgres")) {
        seen.add("postgres");
        const pgImage = requirePin("postgres");
        const composeEnv = readComposeEnvironment(spec?.environment);
        const pgDb = resolveComposeLiteral(composeEnv["POSTGRES_DB"], "app");
        const pgUser = resolveComposeLiteral(composeEnv["POSTGRES_USER"], "app");
        const pgPassword = resolveComposeLiteral(composeEnv["POSTGRES_PASSWORD"], "");
        const env: Array<{ name: string; value: string }> = [
          { name: "POSTGRES_DB", value: pgDb },
          { name: "POSTGRES_USER", value: pgUser },
          ...(pgPassword
            ? [{ name: "POSTGRES_PASSWORD", value: pgPassword }]
            : [{ name: "POSTGRES_HOST_AUTH_METHOD", value: "trust" }]),
          { name: "PGDATA", value: "/data/pgdata" },
        ];
        services.push({
          name: "postgres",
          image: pgImage,
          port: 5432,
          container: {
            name: "postgres",
            image: pgImage,
            command: ["/usr/local/bin/docker-entrypoint.sh", "postgres", "-h", "127.0.0.1"],
            env,
            volumeMounts: [{ name: "database", mountPath: "/data" }],
          },
          volume: { name: "database", durableDir: {} },
        });
      } else if (isValkey && !seen.has("valkey")) {
        seen.add("valkey");
        const valkeyImage = requirePin("valkey");
        services.push({
          name: "valkey",
          image: valkeyImage,
          port: 6379,
          container: {
            name: "valkey",
            image: valkeyImage,
            command: ["valkey-server", "--appendonly", "no"],
          },
        });
      }
    }
  } catch {
    /* ignore malformed compose files */
  }
  return services;
}

const SECRET_ENV_NAME_PATTERN =
  /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE)(?:_|$)/i;
const RESERVED_SETUP_ENV_PATTERN =
  /^(?:KABIRO_|KUBERNETES_|BAO_|PATH|HOME|USER|LOGNAME|SHELL|TERM|PWD|TMPDIR|LD_PRELOAD|LD_LIBRARY_PATH|BASH_ENV|ENV|IFS|CDPATH|ENV_SUPATH)$/;

function stripEnvQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function readContainerEnv(service: DetectedComposeService | undefined, key: string): string {
  const list = service?.container["env"];
  if (!Array.isArray(list)) return "";
  for (const item of list) {
    if (
      item &&
      typeof item === "object" &&
      (item as { name?: unknown }).name === key &&
      typeof (item as { value?: unknown }).value === "string"
    ) {
      return (item as { value: string }).value;
    }
  }
  return "";
}

function localServiceUrls(services: readonly DetectedComposeService[]): {
  postgresUrl: string;
  cacheUrl: string;
} {
  const pg = services.find((s) => s.name === "postgres");
  const pgUser = readContainerEnv(pg, "POSTGRES_USER") || "postgres";
  const pgPass = readContainerEnv(pg, "POSTGRES_PASSWORD") || "postgres";
  const pgDb = readContainerEnv(pg, "POSTGRES_DB") || "app";
  const postgresUrl = pg
    ? `postgres://${encodeURIComponent(pgUser)}:${encodeURIComponent(pgPass)}@127.0.0.1:${pg.port}/${encodeURIComponent(pgDb)}`
    : "";
  const cache = services.find((s) => s.name === "valkey" || s.name === "redis");
  const cacheUrl = cache ? `redis://127.0.0.1:${cache.port}` : "";
  return { postgresUrl, cacheUrl };
}

function defaultEnvForService(
  name: string,
  urls: { postgresUrl: string; cacheUrl: string },
): string {
  if (urls.postgresUrl && /(?:^|_)DATABASE_URL$|^POSTGRES_URL$/.test(name)) return urls.postgresUrl;
  if (urls.cacheUrl && /^(?:REDIS|VALKEY)_URL$/.test(name)) return urls.cacheUrl;
  return "";
}

function parseEnvVars(
  envExample: string | undefined,
  services: readonly DetectedComposeService[],
): SetupEnvHint[] {
  if (!envExample) return [];
  const byName = new Map<string, SetupEnvHint>();
  const urls = localServiceUrls(services);
  for (const line of envExample.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([A-Z][A-Z0-9_]{1,79})\s*=(.*)$/);
    const name = match?.[1];
    if (!name || RESERVED_SETUP_ENV_PATTERN.test(name) || byName.has(name)) continue;
    const defaultValue = stripEnvQuotes(match[2] ?? "") || defaultEnvForService(name, urls);
    byName.set(name, {
      name,
      defaultValue,
      secretLike: SECRET_ENV_NAME_PATTERN.test(name),
    });
    if (byName.size >= 40) break;
  }
  return [...byName.values()];
}

function buildWorkDockerfile(
  stack: DetectedStack,
  baseImage: string,
  pnpmSpec: string,
  paths: ReadonlySet<string>,
): string {
  const header = `# Pre-baked Kabiro Workspace image for heterogeneous toolchains & dependencies.\n# Build and push to your project registry, then pin the @sha256 digest in .kabiro/actor-template.json.\nFROM ${baseImage}\nWORKDIR /workspace\n`;
  if (stack === "node-pnpm") {
    return `${header}RUN npm install -g --no-audit --no-fund ${pnpmSpec}\nCOPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* ./\nRUN pnpm install --frozen-lockfile --store-dir /tmp/pnpm-store && rm -rf /tmp/pnpm-store\n`;
  }
  if (stack === "node-bun") {
    return `${header}COPY package.json bun.lock* ./\nRUN BUN_INSTALL_CACHE_DIR=/tmp/bun-cache bun install --frozen-lockfile && rm -rf /tmp/bun-cache\n`;
  }
  if (stack === "node-npm") {
    const cmd = paths.has("package-lock.json") ? "npm ci" : "npm install";
    return `${header}COPY package.json package-lock.json* ./\nRUN ${cmd} --cache /tmp/npm-cache --no-audit --no-fund && rm -rf /tmp/npm-cache\n`;
  }
  if (stack === "python") {
    const dep = paths.has("requirements.txt")
      ? "COPY requirements.txt ./\nRUN python3 -m venv .venv && .venv/bin/pip install --no-cache-dir -r requirements.txt\n"
      : "COPY pyproject.toml ./\nRUN python3 -m venv .venv && .venv/bin/pip install --no-cache-dir -e .\n";
    return `${header}${dep}`;
  }
  if (stack === "go") {
    return `${header}COPY go.mod go.sum* ./\nRUN go mod download\n`;
  }
  return `${header}COPY *.sln *.csproj ./\nRUN dotnet restore --nologo\n`;
}

function buildWorkImageWorkflow(stack: DetectedStack): string {
  const lockPaths =
    stack === "node-pnpm"
      ? ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]
      : stack === "node-bun"
        ? ["package.json", "bun.lock"]
        : stack === "node-npm"
          ? ["package.json", "package-lock.json"]
          : stack === "python"
            ? ["pyproject.toml", "requirements.txt"]
            : stack === "go"
              ? ["go.mod", "go.sum"]
              : ["**/*.csproj", "**/*.sln"];
  const pathList = [".kabiro/images/work/Dockerfile", ...lockPaths]
    .map((p) => `      - ${JSON.stringify(p)}`)
    .join("\n");
  return `name: Build Kabiro Work Image
on:
  workflow_dispatch:
  push:
    branches: [main]
    paths:
${pathList}

jobs:
  build-work-image:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Build and push pre-baked work image
        run: |
          IMAGE="\${KABIRO_PROJECT_REGISTRY:?Set KABIRO_PROJECT_REGISTRY}/work"
          docker build -f .kabiro/images/work/Dockerfile -t "\${IMAGE}:latest" .
          docker push "\${IMAGE}:latest"
`;
}

function buildVerificationWorkflow(verifyRun: string): string {
  return `name: Kabiro Verification
on:
  pull_request:

jobs:
  verify:
    runs-on: kabiro-verification
    steps:
      - name: Run project checks
        working-directory: \${{ env.KABIRO_CHECKOUT_ROOT }}
        run: ${JSON.stringify(verifyRun)}
`;
}

function parseExistingSystemContract(raw: string | undefined): SystemContract | null {
  if (!raw) return null;
  try {
    return parseSystemContract(raw);
  } catch {
    return null;
  }
}

export function proposeRepositorySetup(input: {
  filePaths: readonly string[];
  existingFiles: Readonly<Record<string, string | undefined>>;
  imageOverrides?: Readonly<Record<string, string>> | undefined;
}): SetupProposal {
  const paths = new Set(input.filePaths);
  const rootPkg = parsePackageJson(input.existingFiles["package.json"]);
  const detected = detectStack(paths, rootPkg, input.existingFiles);
  const workImage = input.imageOverrides?.["work"] ?? detected.image;
  const composeText =
    input.existingFiles["docker-compose.yml"] ??
    input.existingFiles["docker-compose.yaml"] ??
    input.existingFiles["compose.yaml"] ??
    input.existingFiles["compose.yml"];
  const detectedServices = detectComposeServices(composeText);

  const existingSystemRaw = input.existingFiles[".kabiro/system.json"];
  const parsedSystem = parseExistingSystemContract(existingSystemRaw);
  const systemObj =
    parsedSystem ?? buildDefaultSystemContract(detected.stack, rootPkg, input.existingFiles);
  const systemContent =
    parsedSystem && existingSystemRaw !== undefined
      ? existingSystemRaw
      : `${JSON.stringify(systemObj, null, 2)}\n`;

  const existingTemplateRaw = input.existingFiles[".kabiro/actor-template.json"];
  const templateObj = {
    containers: [
      {
        name: "work",
        image: workImage,
        ...(!input.imageOverrides?.["work"] && detected.prepCommand
          ? { command: ["/bin/sh", "-ec", detected.prepCommand] }
          : {}),
        volumeMounts: [{ name: "source", mountPath: "/workspace" }],
      },
      ...detectedServices.map((s) => ({
        ...s.container,
        image: input.imageOverrides?.[s.name] ?? s.image,
      })),
    ],
    volumes: [
      { name: "source", durableDir: {} },
      ...detectedServices.flatMap((s) => (s.volume ? [s.volume] : [])),
    ],
  };
  const templateContent =
    existingTemplateRaw &&
    validateAdoptionFiles([{ path: ".kabiro/actor-template.json", content: existingTemplateRaw }])
      .valid
      ? existingTemplateRaw
      : `${JSON.stringify(templateObj, null, 2)}\n`;

  const existingVerifyRaw = input.existingFiles[".forgejo/workflows/kabiro-verification.yml"];
  const verifyContent =
    existingVerifyRaw &&
    validateAdoptionFiles([
      { path: ".forgejo/workflows/kabiro-verification.yml", content: existingVerifyRaw },
    ]).valid
      ? existingVerifyRaw
      : buildVerificationWorkflow(detected.verifyRun);

  const files: SetupProposalFile[] = [
    {
      path: ".kabiro/actor-template.json",
      content: templateContent,
      action:
        existingTemplateRaw === templateContent && existingTemplateRaw !== undefined
          ? "keep"
          : "create",
    },
    {
      path: ".kabiro/system.json",
      content: systemContent,
      action:
        existingSystemRaw === systemContent && existingSystemRaw !== undefined ? "keep" : "create",
    },
    {
      path: ".forgejo/workflows/kabiro-verification.yml",
      content: verifyContent,
      action:
        existingVerifyRaw === verifyContent && existingVerifyRaw !== undefined ? "keep" : "create",
    },
  ];

  const validation = validateAdoptionFiles(files.map(({ path, content }) => ({ path, content })));
  if (!validation.valid) {
    throw new Error(
      `Generated setup configuration failed validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
    );
  }

  const envVars = parseEnvVars(input.existingFiles[".env.example"], detectedServices);
  const pnpmSpec = detectPnpmSpec(rootPkg, input.existingFiles["mise.toml"]);
  const workDockerfilePath = ".kabiro/images/work/Dockerfile";
  const workImageWorkflowPath = ".forgejo/workflows/kabiro-work-image.yml";
  const optionalWorkImageFiles: SetupProposalFile[] = [
    {
      path: workDockerfilePath,
      content:
        input.existingFiles[workDockerfilePath] ??
        buildWorkDockerfile(detected.stack, workImage, pnpmSpec, paths),
      action: paths.has(workDockerfilePath) ? "keep" : "create",
    },
    {
      path: workImageWorkflowPath,
      content: input.existingFiles[workImageWorkflowPath] ?? buildWorkImageWorkflow(detected.stack),
      action: paths.has(workImageWorkflowPath) ? "keep" : "create",
    },
  ];
  return {
    stack: detected.stack,
    stackLabel: detected.label,
    workImage,
    services: detectedServices.map(({ name, image, port }) => ({
      name,
      image: input.imageOverrides?.[name] ?? image,
      port,
    })),
    envHints: envVars.map((v) => v.name),
    envVars,
    apps: systemObj.apps.map(({ id, label, port }) => ({ id, label, port })),
    files,
    optionalWorkImageFiles,
    missingFiles: files.filter((f) => f.action === "create").map((f) => f.path),
  };
}
