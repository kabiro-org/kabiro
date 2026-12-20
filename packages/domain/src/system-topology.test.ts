import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseSystemContract } from "./system-contract";
import {
  ARTIFACT_RULES,
  detectRepoDeliveryArtifacts,
  parseActorTemplateContainers,
  parseSystemJsonSafe,
  SYSTEM_COMPONENT_CATALOG,
  type SystemDeliveryArtifact,
  type SystemNodeHealth,
  synthesizeSystemTopology,
} from "./system-topology";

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
const webApp = {
  id: "web",
  label: "Web",
  command: ["npm", "run", "dev"],
  port: 4300,
  healthPath: "/",
};
const sysJson = (architecture: Record<string, unknown>, app = webApp) =>
  JSON.stringify({ version: 1, primaryApp: "web", apps: [app], architecture });
const webComp = (over: Record<string, unknown> = {}) => ({
  id: "web",
  name: "Web",
  kind: "app",
  tier: "edge",
  role: "A",
  paths: [],
  ...over,
});

test("starter-app system.json, workspace draft overlay, OTLP merge, and fallback parsing", () => {
  const starterRoot = resolve(import.meta.dir, "../../../templates/starter-app");
  const rawStarter = readFileSync(resolve(starterRoot, ".kabiro/system.json"), "utf8");
  const contract = parseSystemContract(rawStarter);
  for (const c of contract.architecture?.components ?? [])
    for (const rel of c.paths) expect(existsSync(resolve(starterRoot, rel))).toBe(true);

  const starter = topo({
    projectName: "Kabiro Starter",
    repoPaths: [
      ".kabiro/system.json",
      ".kabiro/actor-template.json",
      "src/server.ts",
      "src/auth.ts",
      "src/db/schema.ts",
      "src/otel.ts",
    ],
    repoFiles: [
      rf(".kabiro/system.json", rawStarter),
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
  expect(starter.mode).toBe("declared");
  expect(starter.nodes.map((n) => n.id)).toEqual([
    "service:web",
    "service:auth",
    "datastore:postgres",
    "pipeline:otel",
  ]);
  expect(nd(starter, "service:web")).toMatchObject({
    kind: "app",
    tier: "edge",
    health: "healthy",
    source: "declared",
    runtimeAppId: "web",
  });
  expect(starter.runtime.containers.map((c) => c.name)).toEqual(["work", "postgres"]);
  expect(starter.findings.some((f) => f.id === "otel-hook-unconnected")).toBe(true);

  const astro = topo({
    projectName: "ADAC Astro",
    repoPaths: [
      ".kabiro/system.json",
      "astro.config.mjs",
      "src/pages/index.astro",
      "wrangler.toml",
    ],
    repoFiles: [
      rf(
        ".kabiro/system.json",
        sysJson({
          summary: "Astro editorial site",
          components: [
            webComp({
              name: "ADAC Astro Web",
              tech: "Astro 5",
              appId: "web",
              paths: ["astro.config.mjs", "src/pages/index.astro"],
            }),
            {
              id: "cms",
              name: "Editorial CMS",
              kind: "external",
              tier: "data",
              role: "CMS API",
              tech: "REST API",
              paths: ["src/lib/cms.ts"],
            },
          ],
          connections: [{ from: "web", to: "cms", label: "Fetches articles", protocol: "HTTPS" }],
        }),
      ),
    ],
    workspaceOverlayPaths: [".kabiro/system.json"],
  });
  expect(astro.nodes.map((n) => n.id)).toEqual(["service:web", "external:cms"]);
  expect(nd(astro, "service:web")).toMatchObject({
    label: "ADAC Astro Web",
    tech: "Astro 5",
    source: "workspace",
  });
  expect(astro.deliveryArtifacts).toEqual([
    { kind: "hosting", tool: "Cloudflare", path: "wrangler.toml" },
  ]);
  expect(astro.edges).toContainEqual(
    expect.objectContaining({
      from: "service:web",
      to: "external:cms",
      label: "Fetches articles · HTTPS",
    }),
  );

  const ts = "2026-12-19T12:00:00.000Z";
  const otel = topo({
    hasMonitoringHook: true,
    repoPaths: [".kabiro/system.json", "src/server.ts", "src/db/schema.ts"],
    repoFiles: [
      rf(
        ".kabiro/system.json",
        sysJson({
          summary: "Web + PostgreSQL",
          components: [
            webComp({ name: "Web App", appId: "web", paths: ["src/server.ts"] }),
            {
              id: "primary-db",
              name: "PostgreSQL",
              kind: "datastore",
              tier: "data",
              role: "DB",
              tech: "PostgreSQL 17",
              paths: ["src/db/schema.ts"],
            },
          ],
          connections: [{ from: "web", to: "primary-db", label: "Drizzle SQL" }],
        }),
      ),
    ],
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
  expect(nd(otel, "service:web")).toMatchObject({
    health: "degraded",
    version: "1.4.2",
    metrics: { runs: 20, errors: 1 },
  });
  expect(otel.nodes.filter((n) => n.kind === "datastore")).toHaveLength(1);
  expect(nd(otel, "datastore:primary-db")).toMatchObject({
    health: "degraded",
    metrics: { runs: 8, errors: 1 },
  });

  expect([parseSystemJsonSafe("{bad"), parseActorTemplateContainers("{bad")]).toEqual([null, []]);
  expect(SYSTEM_COMPONENT_CATALOG.length).toBeGreaterThanOrEqual(5);
  expect(ARTIFACT_RULES.length).toBeGreaterThan(0);
  const plain = topo({
    projectName: "Plain Repo",
    repoPaths: ["apps/api/index.ts", "migrations/001.sql", "redis.ts"],
  });
  expect(plain.nodes.map((n) => n.id)).toEqual(["service:plain-repo"]);
});

test.each<[string, Record<string, unknown>]>([
  [
    "duplicate IDs",
    {
      summary: "D",
      components: [webComp(), webComp({ name: "Web 2", role: "B" })],
      connections: [],
    },
  ],
  ["unknown appId", { summary: "A", components: [webComp({ appId: "missing" })], connections: [] }],
  [
    "self-loop",
    {
      summary: "S",
      components: [webComp()],
      connections: [{ from: "web", to: "web", label: "loop" }],
    },
  ],
  [
    "unknown target",
    {
      summary: "U",
      components: [webComp()],
      connections: [{ from: "web", to: "ghost", label: "calls" }],
    },
  ],
  [
    "path traversal",
    { summary: "T", components: [webComp({ paths: ["../secret"] })], connections: [] },
  ],
])("parseSystemContract rejects invalid architecture (%s)", (_label, architecture) => {
  expect(() => parseSystemContract(sysJson(architecture))).toThrow();
});

test.each<[string, string[], SystemDeliveryArtifact[]]>([
  [
    "Terraform/GitLab/Compose",
    ["infra/main.tf", "infra/variables.tf", ".gitlab-ci.yml", "compose.yaml"],
    [
      { kind: "iac", tool: "Terraform / OpenTofu", path: "infra/" },
      { kind: "ci", tool: "GitLab CI", path: ".gitlab-ci.yml" },
      { kind: "compose", tool: "Docker Compose", path: "compose.yaml" },
    ],
  ],
  [
    "Helm/K8s/Forgejo/Docker",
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
    "Cloudflare/Release/GHA",
    [".kabiro/release.json", "wrangler.toml", ".github/workflows/ci.yml"],
    [
      { kind: "release", tool: "Kabiro Release", path: ".kabiro/release.json" },
      { kind: "hosting", tool: "Cloudflare", path: "wrangler.toml" },
      { kind: "ci", tool: "GitHub Actions", path: ".github/workflows/" },
    ],
  ],
  [
    "Pulumi overrides infra/",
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
])("incident status %s -> openIncidents=%d, health=%s", (status, wantOpen, wantHealth) => {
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
  expect(nd(snap, "service:orders-api")).toMatchObject({
    health: wantHealth,
    metrics: { openIncidents: wantOpen },
  });
});
