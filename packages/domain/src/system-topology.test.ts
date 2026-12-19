import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseSystemContract } from "./system-contract";
import { synthesizeSystemTopology } from "./system-topology";
import {
  detectRepoDeliveryArtifacts,
  parseActorTemplateContainers,
  parseSystemJsonSafe,
  SYSTEM_COMPONENT_CATALOG,
  type SystemDeliveryArtifact,
  type SystemNodeHealth,
} from "./system-topology-discovery";

type TopoIn = Parameters<typeof synthesizeSystemTopology>[0];

const topo = (o: Partial<TopoIn> = {}) =>
  synthesizeSystemTopology({
    projectId: "p1",
    projectName: "Shop",
    hasMonitoringHook: false,
    repoPaths: [],
    repoFiles: [],
    incidents: [],
    mcps: [],
    latestRelease: null,
    ...o,
  });

const rf = (path: string, content: string) => ({ path, content });
const nd = (s: ReturnType<typeof topo>, id: string) => s.nodes.find((n) => n.id === id);

test("real templates/starter-app/.kabiro/system.json parses, cites real files on disk, and synthesizes Starter topology", () => {
  const starterRoot = resolve(import.meta.dir, "../../../templates/starter-app");
  const systemJsonRaw = readFileSync(resolve(starterRoot, ".kabiro/system.json"), "utf8");
  const contract = parseSystemContract(systemJsonRaw);
  expect(contract.architecture).toBeDefined();
  for (const comp of contract.architecture?.components ?? []) {
    for (const rel of comp.paths) {
      expect(existsSync(resolve(starterRoot, rel))).toBe(true);
    }
  }

  const snap = topo({
    projectName: "Kabiro Starter",
    hasMonitoringHook: false,
    repoPaths: [
      ".kabiro/system.json",
      ".kabiro/actor-template.json",
      "src/server.ts",
      "src/auth.ts",
      "src/db/schema.ts",
      "src/otel.ts",
    ],
    repoFiles: [
      rf(".kabiro/system.json", systemJsonRaw),
      rf(
        ".kabiro/actor-template.json",
        JSON.stringify({
          containers: [
            {
              name: "work",
              image: "registry.test/work@sha256:aaa",
              volumeMounts: [{ name: "source" }],
            },
            {
              name: "postgres",
              image: "registry.test/postgres@sha256:bbb",
              volumeMounts: [{ name: "database" }],
            },
          ],
        }),
      ),
    ],
    runtime: {
      stagingState: "ready",
      stagingRevision: "abcdef1234567890",
      activeWorkspaces: 1,
      apps: [
        {
          id: "web",
          label: "Web app",
          port: 4300,
          healthPath: "/health",
          command: "npm run dev",
          primary: true,
          stagingReady: true,
        },
      ],
    },
  });

  expect(snap.mode).toBe("declared");
  expect(snap.architecture?.summary).toContain("TanStack Solid Start");
  expect(snap.nodes.map((n) => n.id)).toEqual([
    "service:web",
    "service:auth",
    "datastore:postgres",
    "pipeline:otel",
  ]);
  expect(nd(snap, "service:web")).toMatchObject({
    kind: "app",
    tier: "edge",
    health: "healthy",
    source: "declared",
    runtimeAppId: "web",
  });
  expect(snap.runtime.containers.map((c) => c.name)).toEqual(["work", "postgres"]);
  expect(snap.findings.some((f) => f.id === "otel-hook-unconnected")).toBe(true);
});

test("declared .kabiro/system.json architecture for an Astro site + Workspace live draft overlay", () => {
  const astroSystemJson = JSON.stringify({
    version: 1,
    primaryApp: "web",
    apps: [
      {
        id: "web",
        label: "ADAC Website",
        command: ["pnpm", "exec", "astro", "dev", "--host", "127.0.0.1", "--port", "4321"],
        port: 4321,
        healthPath: "/",
      },
    ],
    architecture: {
      summary: "Astro 5 editorial site with external CMS API and Cloudflare static delivery",
      components: [
        {
          id: "web",
          name: "ADAC Astro Web",
          kind: "app",
          tier: "edge",
          role: "Astro 5 editorial pages and interactive islands",
          tech: "Astro 5",
          appId: "web",
          paths: ["astro.config.mjs", "src/pages/index.astro"],
        },
        {
          id: "cms",
          name: "Editorial CMS",
          kind: "external",
          tier: "data",
          role: "Headless CMS API queried at build time",
          tech: "REST API",
          paths: ["src/lib/cms.ts"],
        },
      ],
      connections: [{ from: "web", to: "cms", label: "Fetches articles", protocol: "HTTPS" }],
    },
  });

  const snap = topo({
    projectName: "ADAC Astro",
    repoPaths: [
      ".kabiro/system.json",
      "astro.config.mjs",
      "src/pages/index.astro",
      "wrangler.toml",
    ],
    repoFiles: [rf(".kabiro/system.json", astroSystemJson)],
    workspaceOverlayPaths: [".kabiro/system.json"],
  });

  expect(snap.mode).toBe("declared");
  expect(snap.nodes.map((n) => n.id)).toEqual(["service:web", "external:cms"]);
  expect(nd(snap, "service:web")).toMatchObject({
    label: "ADAC Astro Web",
    tech: "Astro 5",
    source: "workspace",
    evidencePaths: ["astro.config.mjs", "src/pages/index.astro"],
  });
  expect(snap.nodes.some((n) => n.kind === "datastore")).toBe(false);
  expect(snap.deliveryArtifacts).toEqual([
    { kind: "hosting", tool: "Cloudflare", path: "wrangler.toml" },
  ]);
  expect(snap.edges).toContainEqual(
    expect.objectContaining({
      from: "service:web",
      to: "external:cms",
      label: "Fetches articles · HTTPS",
    }),
  );
});

test("OTLP services & edges merge onto declared .kabiro/system.json components without duplicating datastores", () => {
  const sysJson = JSON.stringify({
    version: 1,
    primaryApp: "web",
    apps: [
      { id: "web", label: "Web", command: ["npm", "run", "dev"], port: 4300, healthPath: "/" },
    ],
    architecture: {
      summary: "Web + PostgreSQL",
      components: [
        {
          id: "web",
          name: "Web App",
          kind: "app",
          tier: "edge",
          role: "SSR app",
          tech: "Solid Start",
          appId: "web",
          paths: ["src/server.ts"],
        },
        {
          id: "primary-db",
          name: "PostgreSQL",
          kind: "datastore",
          tier: "data",
          role: "Primary database",
          tech: "PostgreSQL 17",
          paths: ["src/db/schema.ts"],
        },
      ],
      connections: [{ from: "web", to: "primary-db", label: "Drizzle SQL" }],
    },
  });

  const ts = "2026-12-19T12:00:00.000Z";
  const snap = topo({
    hasMonitoringHook: true,
    repoPaths: [".kabiro/system.json", "src/server.ts", "src/db/schema.ts"],
    repoFiles: [rf(".kabiro/system.json", sysJson)],
    observedServices: [
      {
        name: "web",
        version: "1.4.2",
        environment: "production",
        runs: 10,
        errors: 1,
        avgDurationMs: 20,
        lastSeenAt: ts,
      },
      {
        name: "web",
        version: "1.4.2",
        environment: "production",
        runs: 10,
        errors: 0,
        avgDurationMs: 10,
        lastSeenAt: ts,
      },
    ],
    observedEdges: [
      {
        fromService: "web",
        toTarget: "postgres",
        targetKind: "datastore",
        kind: "uses",
        label: "postgresql",
        count: 5,
        errors: 0,
        avgDurationMs: 4,
        lastSeenAt: ts,
      },
      {
        fromService: "web",
        toTarget: "postgres",
        targetKind: "datastore",
        kind: "uses",
        label: "postgresql",
        count: 3,
        errors: 1,
        avgDurationMs: 12,
        lastSeenAt: ts,
      },
    ],
  });

  expect(nd(snap, "service:web")).toMatchObject({
    health: "degraded",
    version: "1.4.2",
    metrics: { runs: 20, errors: 1 },
  });
  expect(snap.nodes.filter((n) => n.kind === "datastore")).toHaveLength(1);
  expect(nd(snap, "datastore:primary-db")).toMatchObject({
    health: "degraded",
    metrics: { runs: 8, errors: 1 },
  });
});

test.each<[string, Record<string, unknown>]>([
  [
    "duplicate component IDs",
    {
      summary: "Dup",
      components: [
        { id: "web", name: "Web", kind: "app", tier: "edge", role: "A", paths: [] },
        { id: "web", name: "Web 2", kind: "app", tier: "edge", role: "B", paths: [] },
      ],
      connections: [],
    },
  ],
  [
    "unknown appId reference",
    {
      summary: "Bad appId",
      components: [
        {
          id: "web",
          name: "Web",
          kind: "app",
          tier: "edge",
          role: "A",
          appId: "missing",
          paths: [],
        },
      ],
      connections: [],
    },
  ],
  [
    "self-referencing connection",
    {
      summary: "Self edge",
      components: [{ id: "web", name: "Web", kind: "app", tier: "edge", role: "A", paths: [] }],
      connections: [{ from: "web", to: "web", label: "loop" }],
    },
  ],
  [
    "unknown connection target",
    {
      summary: "Bad edge",
      components: [{ id: "web", name: "Web", kind: "app", tier: "edge", role: "A", paths: [] }],
      connections: [{ from: "web", to: "ghost", label: "calls" }],
    },
  ],
  [
    "path traversal in paths[]",
    {
      summary: "Traversal",
      components: [
        { id: "web", name: "Web", kind: "app", tier: "edge", role: "A", paths: ["../secret"] },
      ],
      connections: [],
    },
  ],
])("parseSystemContract rejects invalid architecture (%s)", (_label, architecture) => {
  const raw = JSON.stringify({
    version: 1,
    primaryApp: "web",
    apps: [
      { id: "web", label: "Web", command: ["npm", "run", "dev"], port: 4300, healthPath: "/" },
    ],
    architecture,
  });
  expect(() => parseSystemContract(raw)).toThrow();
});

test("runtime parsers tolerate malformed JSON safely and expose component catalog", () => {
  expect(parseSystemJsonSafe("{bad")).toBeNull();
  expect(parseActorTemplateContainers("{bad")).toEqual([]);
  expect(SYSTEM_COMPONENT_CATALOG.length).toBeGreaterThanOrEqual(5);
});

test.each<[string, string[], SystemDeliveryArtifact[]]>([
  [
    "Terraform, GitLab CI, and Compose",
    ["infra/main.tf", "infra/variables.tf", ".gitlab-ci.yml", "compose.yaml"],
    [
      { kind: "iac", tool: "Terraform / OpenTofu", path: "infra/" },
      { kind: "ci", tool: "GitLab CI", path: ".gitlab-ci.yml" },
      { kind: "compose", tool: "Docker Compose", path: "compose.yaml" },
    ],
  ],
  [
    "Helm, Kubernetes, Forgejo Actions, and Dockerfile",
    [
      "helm/app/Chart.yaml",
      "k8s/deployment.yaml",
      ".forgejo/workflows/release.yml",
      "apps/api/Dockerfile",
      "node_modules/pkg/Dockerfile",
    ],
    [
      { kind: "iac", tool: "Helm", path: "helm/" },
      { kind: "iac", tool: "Kubernetes", path: "k8s/" },
      { kind: "ci", tool: "Forgejo Actions", path: ".forgejo/workflows/" },
      { kind: "container", tool: "Docker", path: "apps/api/Dockerfile" },
    ],
  ],
  [
    "Astro static hosting (Cloudflare + Kabiro Release)",
    [".kabiro/release.json", "wrangler.toml", ".github/workflows/ci.yml"],
    [
      { kind: "release", tool: "Kabiro Release", path: ".kabiro/release.json" },
      { kind: "hosting", tool: "Cloudflare", path: "wrangler.toml" },
      { kind: "ci", tool: "GitHub Actions", path: ".github/workflows/" },
    ],
  ],
  [
    "Pulumi under infra/ supersedes generic infra/",
    ["infra/Pulumi.yaml", "infra/index.ts", ".github/workflows/ci.yml"],
    [
      { kind: "iac", tool: "Pulumi", path: "infra/" },
      { kind: "ci", tool: "GitHub Actions", path: ".github/workflows/" },
    ],
  ],
])("detectRepoDeliveryArtifacts detects %s", (_label, paths, want) => {
  expect(detectRepoDeliveryArtifacts(paths)).toEqual(want);
});

test.each<[string, number, SystemNodeHealth]>([
  ["queued", 1, "error"],
  ["diagnosing", 1, "error"],
  ["prepared", 1, "error"],
  ["blocked", 1, "error"],
  ["insufficient-context", 0, "degraded"],
  ["not-application-defect", 0, "degraded"],
  ["implementing", 0, "degraded"],
])("incident status %s maps to openIncidents=%d and health=%s", (status, wantOpen, wantHealth) => {
  const snap = topo({
    hasMonitoringHook: true,
    incidents: [
      {
        id: `inc-${status}`,
        title: `Incident (${status})`,
        status,
        context: JSON.stringify({
          source: "opentelemetry",
          service: "orders-api",
          environment: "production",
        }),
        ticketId: null,
        createdAt: "2026-12-06T09:00:00.000Z",
      },
    ],
  });
  expect(snap.summary.openIncidents).toBe(wantOpen);
  expect(nd(snap, "service:orders-api")?.metrics.openIncidents).toBe(wantOpen);
  expect(nd(snap, "service:orders-api")?.health).toBe(wantHealth);
});
