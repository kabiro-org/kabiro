import { parse as parseYAML } from "yaml";
import { parseSystemContract, type SystemContract } from "#domain/system-contract";
import imagePins from "../../../../../deploy/helm/kabiro/image-pins.json";
import { validateAdoptionFiles } from "./configuration";

type DetectedStack = "node-pnpm" | "node-bun" | "node-npm" | "python" | "go" | "dotnet";

type SetupProposalFile = {
  path: string;
  content: string;
  action: "create" | "keep";
};

export type SetupProposal = {
  stack: DetectedStack;
  stackLabel: string;
  workImage: string;
  services: Array<{ name: string; image: string; port: number }>;
  customDockerfiles: Array<{ name: string; path: string }>;
  envHints: string[];
  apps: Array<{ id: string; label: string; port: number }>;
  files: SetupProposalFile[];
  missingFiles: string[];
};

const PINS = imagePins as Record<string, string>;
function requirePin(name: string): string {
  const value = PINS[name];
  if (!value) throw new Error(`Missing pinned image "${name}" in image-pins.json`);
  return value;
}

function detectStack(paths: ReadonlySet<string>): {
  stack: DetectedStack;
  label: string;
  image: string;
  prepCommand: string;
  verifyRun: string;
} {
  if (paths.has("pnpm-lock.yaml") || paths.has("pnpm-workspace.yaml")) {
    return {
      stack: "node-pnpm",
      label: "Node.js (pnpm)",
      image: requirePin("nodeWork"),
      prepCommand: "npm_config_cache=/tmp/.npm npx --yes pnpm@10 install --frozen-lockfile",
      verifyRun:
        "npm_config_cache=/tmp/.npm npx --yes pnpm@10 install --frozen-lockfile && npm_config_cache=/tmp/.npm npx --yes pnpm@10 test",
    };
  }
  if (paths.has("bun.lock") || paths.has("bun.lockb")) {
    return {
      stack: "node-bun",
      label: "Bun",
      image: requirePin("bunWork"),
      prepCommand: "bun install --frozen-lockfile",
      verifyRun: "bun install --frozen-lockfile && bun test",
    };
  }
  if (paths.has("package.json")) {
    return {
      stack: "node-npm",
      label: "Node.js (npm)",
      image: requirePin("nodeWork"),
      prepCommand: paths.has("package-lock.json")
        ? "npm ci --no-audit --no-fund"
        : "npm install --no-audit --no-fund",
      verifyRun: paths.has("package-lock.json")
        ? "npm ci --no-audit --no-fund && npm test"
        : "npm install --no-audit --no-fund && npm test",
    };
  }
  if (paths.has("go.mod")) {
    return {
      stack: "go",
      label: "Go",
      image: requirePin("goWork"),
      prepCommand: "go mod download",
      verifyRun: "go test ./...",
    };
  }
  if ([...paths].some((p) => p.endsWith(".csproj") || p.endsWith(".sln"))) {
    return {
      stack: "dotnet",
      label: ".NET / C#",
      image: requirePin("dotnetWork"),
      prepCommand: "dotnet restore",
      verifyRun: "dotnet test",
    };
  }
  if (paths.has("pyproject.toml") || paths.has("requirements.txt")) {
    return {
      stack: "python",
      label: "Python",
      image: requirePin("pythonWork"),
      prepCommand: paths.has("requirements.txt")
        ? "pip install --no-cache-dir -r requirements.txt"
        : "pip install --no-cache-dir -e .",
      verifyRun: "pytest",
    };
  }
  return {
    stack: "node-npm",
    label: "Node.js",
    image: requirePin("nodeWork"),
    prepCommand: "true",
    verifyRun: "true",
  };
}

function detectComposeServices(composeText: string | undefined) {
  const services: Array<{
    name: string;
    image: string;
    port: number;
    container: Record<string, unknown>;
    volume?: Record<string, unknown>;
  }> = [];
  if (!composeText) return services;
  try {
    const parsed = parseYAML(composeText, { maxAliasCount: 20 }) as {
      services?: Record<string, { image?: unknown }>;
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
        services.push({
          name: "postgres",
          image: pgImage,
          port: 5432,
          container: {
            name: "postgres",
            image: pgImage,
            command: ["/usr/local/bin/docker-entrypoint.sh", "postgres", "-h", "127.0.0.1"],
            env: [
              { name: "POSTGRES_DB", value: "app" },
              { name: "POSTGRES_USER", value: "app" },
              { name: "POSTGRES_HOST_AUTH_METHOD", value: "trust" },
              { name: "PGDATA", value: "/data/pgdata" },
            ],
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

function parseEnvHints(envExample: string | undefined): string[] {
  if (!envExample) return [];
  const keys = new Set<string>();
  for (const line of envExample.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([A-Z][A-Z0-9_]{1,79})\s*=/);
    if (match?.[1]) keys.add(match[1]);
  }
  return [...keys].slice(0, 40);
}

function buildDefaultSystemContract(
  stack: DetectedStack,
  packageJsonText: string | undefined,
): SystemContract {
  if (stack.startsWith("node-")) {
    let devScript = "dev";
    try {
      const pkg = packageJsonText
        ? (JSON.parse(packageJsonText) as { scripts?: Record<string, string> })
        : undefined;
      if (pkg?.scripts && !pkg.scripts["dev"] && pkg.scripts["start"]) devScript = "start";
    } catch {
      /* fallback */
    }
    const command =
      stack === "node-pnpm"
        ? ["npx", "--yes", "pnpm@10", "run", devScript]
        : stack === "node-bun"
          ? ["bun", "run", devScript]
          : ["npm", "run", devScript];
    return {
      version: 1,
      primaryApp: "web",
      apps: [
        {
          id: "web",
          label: "Web app",
          command,
          port: 3000,
          healthPath: "/",
        },
      ],
    };
  }
  if (stack === "go") {
    return {
      version: 1,
      primaryApp: "app",
      apps: [
        {
          id: "app",
          label: "Go service",
          command: ["go", "run", "."],
          port: 8080,
          healthPath: "/",
        },
      ],
    };
  }
  if (stack === "dotnet") {
    return {
      version: 1,
      primaryApp: "app",
      apps: [
        { id: "app", label: ".NET app", command: ["dotnet", "run"], port: 5000, healthPath: "/" },
      ],
    };
  }
  return {
    version: 1,
    primaryApp: "app",
    apps: [
      {
        id: "app",
        label: "Python app",
        command: ["python3", "-m", "http.server", "8000"],
        port: 8000,
        healthPath: "/",
      },
    ],
  };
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
        run: ${verifyRun}
`;
}

export function proposeRepositorySetup(input: {
  filePaths: readonly string[];
  existingFiles: Readonly<Record<string, string | undefined>>;
  imageOverrides?: Readonly<Record<string, string>> | undefined;
}): SetupProposal {
  const paths = new Set(input.filePaths);
  const detected = detectStack(paths);
  const workImage = input.imageOverrides?.["work"] ?? detected.image;
  const composeText =
    input.existingFiles["docker-compose.yml"] ??
    input.existingFiles["compose.yaml"] ??
    input.existingFiles["compose.yml"];
  const detectedServices = detectComposeServices(composeText);
  const customDockerfiles = input.filePaths
    .map((p) => {
      const m = p.match(/^\.kabiro\/images\/([a-z][a-z0-9-]{0,61})\/Dockerfile$/);
      return m?.[1] ? { name: m[1], path: p } : null;
    })
    .filter((entry): entry is { name: string; path: string } => entry !== null);

  let parsedSystem: SystemContract | null = null;
  const existingSystemRaw = input.existingFiles[".kabiro/system.json"];
  if (existingSystemRaw) {
    try {
      parsedSystem = parseSystemContract(existingSystemRaw);
    } catch {
      parsedSystem = null;
    }
  }
  const systemObj =
    parsedSystem ?? buildDefaultSystemContract(detected.stack, input.existingFiles["package.json"]);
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
        command: ["/bin/sh", "-ec", detected.prepCommand],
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

  return {
    stack: detected.stack,
    stackLabel: detected.label,
    workImage,
    services: detectedServices.map((s) => ({
      name: s.name,
      image: input.imageOverrides?.[s.name] ?? s.image,
      port: s.port,
    })),
    customDockerfiles,
    envHints: parseEnvHints(input.existingFiles[".env.example"]),
    apps: systemObj.apps.map((a) => ({ id: a.id, label: a.label, port: a.port })),
    files,
    missingFiles: files.filter((f) => f.action === "create").map((f) => f.path),
  };
}
