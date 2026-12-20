import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseSystemContract } from "./system-contract";
import {
  detectRepoDeliveryArtifacts,
  parseActorTemplateContainers,
  parseSystemJsonSafe,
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
const nd = (s: ReturnType<typeof topo>, id: string) => s.nodes.find((n) => n.id === id);
const webComp = (over: Record<string, unknown> = {}) => ({
  id: "web",
  name: "Web",
  kind: "app",
  tier: "edge",
  role: "A",
  paths: [],
  ...over,
});
const sysJson = (architecture: Record<string, unknown>) =>
  JSON.stringify({
    version: 1,
    primaryApp: "web",
    apps: [
      { id: "web", label: "Web", command: ["npm", "run", "dev"], port: 4300, healthPath: "/" },
    ],
    architecture,
  });

test("starter-app system.json, workspace overlay, OTLP merge, and fallback parsing", () => {
  const starterRoot = resolve(import.meta.dir, "../../../templates/starter-app");
  const rawStarter = readFileSync(resolve(starterRoot, ".kabiro/system.json"), "utf8");
  for (const c of parseSystemContract(rawStarter).architecture?.components ?? [])
    for (const rel of c.paths) expect(existsSync(resolve(starterRoot, rel))).toBe(true);

  const starter = topo({
    projectName: "Kabiro Starter",
    repoPaths: [".kabiro/system.json", ".kabiro/actor-template.json", "src/otel.ts"],
    repoFiles: [
      { path: ".kabiro/system.json", content: rawStarter },
      {
        path: ".kabiro/actor-template.json",
        content: JSON.stringify({
          containers: [
            { name: "work", image: "reg/work@sha256:aaa", volumeMounts: [{ name: "source" }] },
            { name: "postgres", image: "reg/postgres@sha256:bbb", volumeMounts: [{ name: "db" }] },
          ],
        }),
      },
    ],
    runtime: {
      stagingState: "ready",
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
  expect([starter.mode, starter.nodes.map((n) => n.id)]).toEqual([
    "declared",
    ["service:web", "service:auth", "datastore:postgres", "pipeline:otel"],
  ]);
  expect(nd(starter, "service:web")).toMatchObject({ health: "healthy", source: "declared" });
  expect(starter.findings.some((f) => f.id === "otel-hook-unconnected")).toBe(true);

  const ts = "2026-12-19T12:00:00.000Z";
  const otel = topo({
    hasMonitoringHook: true,
    repoPaths: [".kabiro/system.json", "wrangler.toml"],
    repoFiles: [
      {
        path: ".kabiro/system.json",
        content: sysJson({
          summary: "Web + PostgreSQL",
          components: [
            webComp({ name: "Web App", tech: "Astro", appId: "web", paths: ["src/server.ts"] }),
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
          connections: [{ from: "web", to: "primary-db", label: "SQL", protocol: "TCP" }],
        }),
      },
    ],
    workspaceOverlayPaths: [".kabiro/system.json"],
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
        label: "pg",
        count: 8,
        errors: 1,
        avgDurationMs: 8,
        lastSeenAt: ts,
      },
    ],
  });
  expect(nd(otel, "service:web")).toMatchObject({
    source: "workspace",
    health: "degraded",
    version: "1.4.2",
    metrics: { runs: 20, errors: 1 },
  });
  expect(nd(otel, "datastore:primary-db")).toMatchObject({
    health: "degraded",
    metrics: { runs: 8, errors: 1 },
  });
  expect(otel.edges).toContainEqual(
    expect.objectContaining({ from: "service:web", to: "datastore:primary-db" }),
  );
  expect([parseSystemJsonSafe("{bad"), parseActorTemplateContainers("{bad")]).toEqual([null, []]);
  expect(
    topo({ projectName: "Plain Repo", repoPaths: ["apps/api/index.ts"] }).nodes.map((n) => n.id),
  ).toEqual(["service:plain-repo"]);
});

test.each<[string, Record<string, unknown>]>([
  ["duplicate IDs", { summary: "D", components: [webComp(), webComp()], connections: [] }],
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
])("parseSystemContract rejects %s", (_label, architecture) => {
  expect(() => parseSystemContract(sysJson(architecture))).toThrow();
});

test.each<[string, string[], SystemDeliveryArtifact[]]>([
  [
    "Terraform/GitLab/Compose",
    ["infra/main.tf", ".gitlab-ci.yml", "compose.yaml"],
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
      "k8s/dep.yaml",
      ".forgejo/workflows/r.yml",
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
    "Pulumi/Release/Cloudflare/GHA",
    ["infra/Pulumi.yaml", ".kabiro/release.json", "wrangler.toml", ".github/workflows/ci.yml"],
    [
      { kind: "iac", tool: "Pulumi", path: "infra/" },
      { kind: "release", tool: "Kabiro Release", path: ".kabiro/release.json" },
      { kind: "hosting", tool: "Cloudflare", path: "wrangler.toml" },
      { kind: "ci", tool: "GitHub Actions", path: ".github/workflows/" },
    ],
  ],
])("detectRepoDeliveryArtifacts detects %s", (_label, paths, want) => {
  expect(detectRepoDeliveryArtifacts(paths)).toEqual(want);
});

test.each<[string, number, SystemNodeHealth]>([
  ["queued", 1, "error"],
  ["blocked", 1, "error"],
  ["insufficient-context", 0, "degraded"],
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
