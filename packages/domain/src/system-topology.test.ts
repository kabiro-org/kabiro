import {
  layoutSystemTopologyGraph,
  synthesizeSystemTopology,
  SYSTEM_NODE_HEIGHT,
  SYSTEM_NODE_WIDTH,
} from "./system-topology";
import {
  parsePulumiInfraResources,
  SYSTEM_COMPONENT_CATALOG,
  type SystemNodeHealth,
} from "./system-topology-discovery";
import { expect, test } from "bun:test";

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

test("topology synthesis, OTLP health, layout, Pulumi, workspace overlay, and agent ownership", () => {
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
      "apps/web/package.json services/billing-api/main.ts .kabiro/actor-template.json src/mastra/agents/refund-agent/config.ts src/mastra/workflows/refund-flow.ts".split(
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
        mcpConnectionIds: ["mcp-1"],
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
  expect(
    snap.edges.find((e) => e.from === "agent:refund-agent" && e.to === "mcp:mcp-1")?.inferred,
  ).toBeUndefined();
  expect(snap.edges.find((e) => e.to === "datastore:postgres")?.inferred).toBe(true);

  const { positioned } = layoutSystemTopologyGraph(snap.nodes, snap.edges);
  expect(positioned).toHaveLength(snap.nodes.length);
  for (let i = 0; i < positioned.length; i++) {
    for (let j = i + 1; j < positioned.length; j++) {
      const [a, b] = [positioned[i], positioned[j]];
      if (!a || !b) continue;
      const ox = a.x < b.x + SYSTEM_NODE_WIDTH && b.x < a.x + SYSTEM_NODE_WIDTH;
      const oy = a.y < b.y + SYSTEM_NODE_HEIGHT && b.y < a.y + SYSTEM_NODE_HEIGHT;
      expect(ox && oy).toBe(false);
    }
  }
  const hAgent = [
    { id: "a1", slug: "helper", name: "H", description: "", mcpConnectionIds: [], subAgentIds: [] },
  ];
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

  const pSrc = [
    'const db = new k8s.apps.v1.StatefulSet("orders-postgres", { spec: {} });',
    'const c = new k8s.apps.v1.StatefulSet("orders-redis", { spec: {} });',
    'const api = new k8s.apps.v1.Deployment("orders-api", { spec: {} }, { dependsOn: [db] });',
    'const w = new k8s.apps.v1.Deployment("orders-worker", { spec: {} }, { dependsOn: [c] });',
  ].join("\n");
  const parsed = parsePulumiInfraResources([rf("infra/index.ts", pSrc)]);
  const wantN =
    "datastore:orders-postgres datastore:orders-redis service:orders-api service:orders-worker";
  expect(parsed.nodes.map((n) => `${n.kind}:${n.label}`)).toEqual(wantN.split(" "));
  expect(parsed.edges).toEqual([
    { from: "service:orders-api", to: "datastore:orders-postgres", label: "dependsOn" },
    { from: "service:orders-worker", to: "datastore:orders-redis", label: "dependsOn" },
  ]);
  expect(SYSTEM_COMPONENT_CATALOG.length).toBeGreaterThanOrEqual(6);

  const pin = topo({
    repoPaths: ["infra/index.ts"],
    repoFiles: [rf("infra/index.ts", 'const db = new aws.rds.Instance("orders-postgres", {});')],
    nodePositions: { "datastore:orders-postgres": { x: 420, y: 180 } },
  });
  const laid = layoutSystemTopologyGraph(pin.nodes, pin.edges, pin.nodePositions).positioned;
  const dbPos = laid.find((p) => p.node.id === "datastore:orders-postgres");
  expect([dbPos?.x, dbPos?.y]).toEqual([420, 180]);

  const ovSrc =
    'import * as h from "@pulumi/hcloud";\nexport const db = new h.Server("orders-postgres", {});\nexport const api = new h.Server("orders-api", {}, { dependsOn: [db] });';
  const ov = topo({
    repoPaths: ["infra/index.ts"],
    repoFiles: [rf("infra/index.ts", ovSrc)],
    workspaceOverlayPaths: ["infra/index.ts"],
  });
  expect([
    ov.workspaceOverlayPaths,
    nd(ov, "service:orders-api")?.source,
    nd(ov, "datastore:orders-postgres")?.source,
  ]).toEqual([["infra/index.ts"], "workspace", "workspace"]);
  expect(
    ov.edges.find((e) => e.from === "service:orders-api" && e.to === "datastore:orders-postgres"),
  ).toMatchObject({ label: "dependsOn" });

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
