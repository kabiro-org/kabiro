import { expect, test } from "bun:test";
import { synthesizeSystemTopology } from "./system-topology";
import {
  detectRepoDeliveryArtifacts,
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
    studioAgents: [],
    productionRuns: [],
    incidents: [],
    mcps: [],
    latestRelease: null,
    ...o,
  });

const rf = (path: string, content: string) => ({ path, content });

const nd = (s: ReturnType<typeof topo>, id: string) => s.nodes.find((n) => n.id === id);

const mkRun = (
  status: string,
  feedbackScore: number | null,
  i = 0,
  agentId = "a1",
  entityName = "helper",
) => ({
  id: `r-${i}`,
  agentId,
  entityName,
  kind: "agent" as const,
  status,
  environment: "production",
  promptVersion: "v1",
  durationMs: 250,
  feedbackScore,
});

test("topology synthesis, OTLP health, delivery artifacts, and agent ownership", () => {
  const ctx = JSON.stringify({
    source: "opentelemetry",
    traceId: "t-1",
    service: "billing-api",
    version: "1.4.2",
    environment: "production",
    route: "/api/charge",
    durationMs: 910,
    error: "503 Stripe timeout",
  });
  const agCfg =
    'import { agentConfig } from "@mastra/core/agent"; export default agentConfig({ id: "refund-agent", name: "Refund Agent", model: "openai/gpt-6.1-sol" });';
  const wfCfg =
    'import { createStep, createWorkflow } from "@mastra/core/workflows"; const ask = createStep({ id: "ask", execute: async ({ mastra }) => mastra.getAgent("refund-agent") }); export const refundFlow = createWorkflow({ id: "refund-flow", name: "Refund Flow" }).then(ask).commit();';
  const snap = topo({
    projectName: "Billing",
    hasMonitoringHook: true,
    repoPaths:
      "apps/web/package.json services/billing-api/main.ts .kabiro/actor-template.json src/mastra/agents/refund-agent/config.ts src/mastra/workflows/refund-flow.ts terraform/main.tf .github/workflows/deploy.yml Dockerfile".split(
        " ",
      ),
    repoFiles: [
      rf(".kabiro/actor-template.json", JSON.stringify({ containers: [{ name: "postgres" }] })),
      rf("src/mastra/agents/refund-agent/config.ts", agCfg),
      rf("src/mastra/workflows/refund-flow.ts", wfCfg),
    ],
    studioAgents: [
      {
        id: "a1",
        slug: "refund-agent",
        name: "Refund Agent",
        description: "R",
        subAgentIds: [],
      },
    ],
    productionRuns: [
      { ...mkRun("ok", 0.92, 1, "a1", "refund-agent"), promptVersion: "v3", durationMs: 420 },
    ],
    incidents: [
      {
        id: "i1",
        title: "billing-api: 503",
        status: "queued",
        context: ctx,
        ticketId: null,
        createdAt: "2026-12-06T09:00:00.000Z",
      },
    ],
    mcps: [{ id: "mcp-1", name: "ERP", description: "Orders", connected: true }],
    latestRelease: {
      id: "rel-1",
      version: "1.4.2",
      commitSha: "abcdef1234567890",
      publishedAt: "2026-12-06T08:00:00.000Z",
      artifactCount: 2,
    },
  });
  expect([snap.mode, snap.environments]).toEqual(["observed", ["production"]]);
  expect(snap.summary).toMatchObject({ openIncidents: 1, productionTraces: 1 });
  expect(nd(snap, "service:billing-api")).toMatchObject({
    health: "error",
    version: "1.4.2",
    metrics: { openIncidents: 1 },
  });
  expect(nd(snap, "agent:refund-agent")).toMatchObject({
    health: "healthy",
    version: "v3",
    metrics: { runs: 1, avgScorePct: 92 },
  });
  expect([nd(snap, "datastore:postgres")?.health, Boolean(nd(snap, "release:1.4.2"))]).toEqual([
    "unknown",
    true,
  ]);
  expect(snap.edges.find((e) => e.to === "datastore:postgres")?.inferred).toBe(true);
  expect(snap.deliveryArtifacts.map((a) => `${a.kind}:${a.tool}:${a.path}`)).toEqual([
    "iac:Terraform / OpenTofu:terraform/",
    "ci:GitHub Actions:.github/workflows/",
    "container:Docker:Dockerfile",
  ]);
  expect(SYSTEM_COMPONENT_CATALOG.length).toBeGreaterThanOrEqual(6);

  const hAgent = [{ id: "a1", slug: "helper", name: "H", description: "", subAgentIds: [] }];
  const hCases: [ReturnType<typeof mkRun>[], SystemNodeHealth][] = [
    [[mkRun("error", null, 0), mkRun("ok", null, 1)], "error"],
    [[mkRun("ok", 0.3)], "error"],
    [[mkRun("ok", 0.9)], "healthy"],
  ];
  for (const [productionRuns, want] of hCases)
    expect(
      nd(topo({ hasMonitoringHook: true, studioAgents: hAgent, productionRuns }), "agent:helper")
        ?.health,
    ).toBe(want);

  const ts = "2026-12-06T12:00:00.000Z";
  const live = topo({
    hasMonitoringHook: true,
    repoPaths: ["apps/web-api/index.ts", "packages/db/migrations/0001.sql"],
    observedServices: [
      {
        name: "web-api",
        version: "1.4.2",
        environment: "production",
        runs: 42,
        errors: 0,
        avgDurationMs: 18,
        lastSeenAt: ts,
      },
    ],
    observedEdges: [
      {
        fromService: "web-api",
        toTarget: "postgres",
        targetKind: "datastore",
        kind: "uses",
        label: "postgresql",
        count: 42,
        errors: 0,
        avgDurationMs: 4,
        lastSeenAt: ts,
      },
    ],
  });
  expect(nd(live, "service:web-api")).toMatchObject({
    health: "healthy",
    version: "1.4.2",
    metrics: { runs: 42 },
  });
  expect(live.observedServices).toHaveLength(1);
  expect(nd(live, "datastore:postgres")?.health).toBe("healthy");
  const dbe = live.edges.find((e) => e.from === "service:web-api" && e.to === "datastore:postgres");
  expect([dbe?.inferred, dbe?.label]).toEqual([undefined, "postgresql · 4 ms"]);

  const anna =
    'import { agentConfig } from "@mastra/core/agent"; export default agentConfig({ id: "anna", name: "Anna" });';
  const swf =
    'import { createStep, createWorkflow } from "@mastra/core/workflows"; const s = createStep({ id: "fetch", execute: async () => ({}) }); export const wf = createWorkflow({ id: "search-overview" }).then(s).commit();';
  const nPaths =
    "apps/forms-admin/package.json apps/assistant-api/package.json apps/assistant-api/src/mastra/agents/anna/config.ts apps/assistant-api/src/mastra/workflows/search-overview.ts";
  const nEdge = topo({
    repoPaths: nPaths.split(" "),
    repoFiles: [
      rf("apps/assistant-api/src/mastra/agents/anna/config.ts", anna),
      rf("apps/assistant-api/src/mastra/workflows/search-overview.ts", swf),
    ],
  }).edges.find((e) => e.to === "agent:anna");
  expect([nEdge?.from, nEdge?.inferred]).toEqual(["service:assistant-api", undefined]);
  const rEdge = topo({
    repoPaths: ["apps/forms-admin/package.json", "src/mastra/agents/anna/config.ts"],
    repoFiles: [rf("src/mastra/agents/anna/config.ts", anna)],
  }).edges.find((e) => e.to === "agent:anna");
  expect([rEdge?.from, rEdge?.inferred]).toEqual(["service:forms-admin", true]);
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
  ["uncertain", 1, "error"],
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
