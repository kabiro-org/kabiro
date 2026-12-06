import { describe, expect, test } from "bun:test";
import {
  layoutSystemTopologyGraph,
  parsePulumiInfraResources,
  SYSTEM_COMPONENT_CATALOG,
  SYSTEM_NODE_HEIGHT,
  SYSTEM_NODE_WIDTH,
  synthesizeSystemTopology,
} from "./system-topology";

describe("system topology synthesis & layout", () => {
  test("synthesizes repo services, datastores, Mastra agents/workflows, MCPs, release, and OTLP health honestly", () => {
    const snap = synthesizeSystemTopology({
      projectId: "proj-1",
      projectName: "Billing Portal",
      hasMonitoringHook: true,
      repoPaths: [
        "apps/web/package.json",
        "services/billing-api/main.ts",
        ".kabiro/actor-template.json",
        "src/mastra/agents/refund-agent/config.ts",
        "src/mastra/workflows/refund-flow.ts",
      ],
      repoFiles: [
        {
          path: ".kabiro/actor-template.json",
          content: JSON.stringify({ containers: [{ name: "postgres" }] }),
        },
        {
          path: "src/mastra/agents/refund-agent/config.ts",
          content:
            'import { agentConfig } from "@mastra/core/agent"; export default agentConfig({ id: "refund-agent", name: "Refund Agent", model: "openai/gpt-6.1-sol" });',
        },
        {
          path: "src/mastra/workflows/refund-flow.ts",
          content:
            'import { createStep, createWorkflow } from "@mastra/core/workflows"; const ask = createStep({ id: "ask", execute: async ({ mastra }) => mastra.getAgent("refund-agent") }); export const refundFlow = createWorkflow({ id: "refund-flow", name: "Refund Flow" }).then(ask).commit();',
        },
      ],
      studioAgents: [
        {
          id: "agent-1",
          slug: "refund-agent",
          name: "Refund Agent",
          description: "Handles refund policies",
          mcpConnectionIds: ["mcp-1"],
          subAgentIds: [],
        },
      ],
      productionRuns: [
        {
          id: "run-1",
          agentId: "agent-1",
          entityName: "refund-agent",
          kind: "agent",
          status: "ok",
          environment: "production",
          promptVersion: "v3",
          durationMs: 420,
          feedbackScore: 0.92,
        },
      ],
      incidents: [
        {
          id: "inc-1",
          title: "billing-api: 503 Stripe timeout",
          status: "queued",
          context: JSON.stringify({
            source: "opentelemetry",
            traceId: "t-1",
            service: "billing-api",
            version: "1.4.2",
            environment: "production",
            route: "/api/charge",
            durationMs: 910,
            error: "503 Stripe timeout",
          }),
          ticketId: null,
          createdAt: "2026-12-06T09:00:00.000Z",
        },
      ],
      mcps: [
        {
          id: "mcp-1",
          name: "ERP Lookup",
          description: "Order records",
          connected: true,
        },
      ],
      latestRelease: {
        id: "rel-1",
        version: "1.4.2",
        commitSha: "abcdef1234567890",
        publishedAt: "2026-12-06T08:00:00.000Z",
        artifactCount: 2,
      },
    });

    expect(snap.mode).toBe("observed");
    expect(snap.environments).toEqual(["production"]);
    expect(snap.summary.openIncidents).toBe(1);
    expect(snap.summary.productionTraces).toBe(1);

    const billing = snap.nodes.find((n) => n.id === "service:billing-api");
    expect(billing).toMatchObject({
      health: "error",
      version: "1.4.2",
      environment: "production",
      metrics: { openIncidents: 1 },
    });
    expect(billing?.recentIncidents).toHaveLength(1);

    const refundAgent = snap.nodes.find((n) => n.id === "agent:refund-agent");
    expect(refundAgent).toMatchObject({
      health: "healthy",
      version: "v3",
      metrics: { runs: 1, errors: 0, avgDurationMs: 420, avgScorePct: 92 },
    });

    // Repo-guessed datastores must stay "unknown" (never falsely marked "healthy" without telemetry)
    const postgres = snap.nodes.find((n) => n.id === "datastore:postgres");
    expect(postgres?.health).toBe("unknown");

    expect(snap.nodes.some((n) => n.id === "release:1.4.2")).toBe(true);

    // Explicit agent->MCP edge is non-inferred; heuristic primaryService->postgres edge is flagged inferred
    const mcpEdge = snap.edges.find((e) => e.from === "agent:refund-agent" && e.to === "mcp:mcp-1");
    expect(mcpEdge?.inferred).toBeUndefined();
    const dbEdge = snap.edges.find((e) => e.to === "datastore:postgres");
    expect(dbEdge?.inferred).toBe(true);

    const layout = layoutSystemTopologyGraph(snap.nodes, snap.edges);
    expect(layout.positioned.length).toBe(snap.nodes.length);
    for (let i = 0; i < layout.positioned.length; i += 1) {
      for (let j = i + 1; j < layout.positioned.length; j += 1) {
        const a = layout.positioned[i];
        const b = layout.positioned[j];
        if (!a || !b) continue;
        const overlapX = a.x < b.x + SYSTEM_NODE_WIDTH && b.x < a.x + SYSTEM_NODE_WIDTH;
        const overlapY = a.y < b.y + SYSTEM_NODE_HEIGHT && b.y < a.y + SYSTEM_NODE_HEIGHT;
        expect(overlapX && overlapY).toBe(false);
      }
    }
  });

  test.each([
    {
      name: "marks agent error when error rate >= 25%",
      runs: [
        { status: "error", feedbackScore: null },
        { status: "ok", feedbackScore: null },
      ],
      expectedHealth: "error",
    },
    {
      name: "marks agent error when average score < 50%",
      runs: [{ status: "ok", feedbackScore: 0.3 }],
      expectedHealth: "error",
    },
    {
      name: "marks agent healthy when all runs succeed with strong score",
      runs: [{ status: "ok", feedbackScore: 0.9 }],
      expectedHealth: "healthy",
    },
  ])("agent OTLP health classification: $name", ({ runs, expectedHealth }) => {
    const snap = synthesizeSystemTopology({
      projectId: "proj-2",
      projectName: "Support",
      hasMonitoringHook: true,
      repoPaths: [],
      repoFiles: [],
      studioAgents: [
        {
          id: "a1",
          slug: "helper",
          name: "Helper",
          description: "",
          mcpConnectionIds: [],
          subAgentIds: [],
        },
      ],
      productionRuns: runs.map((r, idx) => ({
        id: `r-${idx}`,
        agentId: "a1",
        entityName: "helper",
        kind: "agent",
        status: r.status,
        environment: "production",
        promptVersion: "v1",
        durationMs: 250,
        feedbackScore: r.feedbackScore,
      })),
      incidents: [],
      mcps: [],
      latestRelease: null,
    });
    expect(snap.nodes.find((n) => n.id === "agent:helper")?.health).toBe(expectedHealth);
  });

  test("parsePulumiInfraResources extracts distinct dependsOn edges even when multiple resources share the same Pulumi type", () => {
    const parsed = parsePulumiInfraResources([
      {
        path: "infra/index.ts",
        content: [
          'const primaryDb = new k8s.apps.v1.StatefulSet("orders-postgres", { spec: {} });',
          'const cache = new k8s.apps.v1.StatefulSet("orders-redis", { spec: {} });',
          'const apiSvc = new k8s.apps.v1.Deployment("orders-api", { spec: {} }, { dependsOn: [primaryDb] });',
          'const workerSvc = new k8s.apps.v1.Deployment("orders-worker", { spec: {} }, { dependsOn: [cache] });',
        ].join("\n"),
      },
    ]);
    expect(parsed.nodes.map((n) => `${n.kind}:${n.label}`)).toEqual([
      "datastore:orders-postgres",
      "datastore:orders-redis",
      "service:orders-api",
      "service:orders-worker",
    ]);
    expect(parsed.edges).toEqual([
      { from: "service:orders-api", to: "datastore:orders-postgres", label: "dependsOn" },
      { from: "service:orders-worker", to: "datastore:orders-redis", label: "dependsOn" },
    ]);
    expect(SYSTEM_COMPONENT_CATALOG.length).toBeGreaterThanOrEqual(6);

    const snap = synthesizeSystemTopology({
      projectId: "proj-3",
      projectName: "Orders",
      hasMonitoringHook: false,
      repoPaths: ["infra/index.ts"],
      repoFiles: [
        {
          path: "infra/index.ts",
          content: 'const primaryDb = new aws.rds.Instance("orders-postgres", {});',
        },
      ],
      nodePositions: { "datastore:orders-postgres": { x: 420, y: 180 } },
      studioAgents: [],
      productionRuns: [],
      incidents: [],
      mcps: [],
      latestRelease: null,
    });
    const layout = layoutSystemTopologyGraph(snap.nodes, snap.edges, snap.nodePositions);
    const dbPos = layout.positioned.find((p) => p.node.id === "datastore:orders-postgres");
    expect(dbPos?.x).toBe(420);
    expect(dbPos?.y).toBe(180);
  });

  test("marks uncommitted Personal Workspace infra files as source='workspace' overlay nodes", () => {
    const infraCode = [
      'import * as hcloud from "@pulumi/hcloud";',
      'export const ordersDb = new hcloud.Server("orders-postgres", {});',
      'export const ordersApi = new hcloud.Server("orders-api", {}, { dependsOn: [ordersDb] });',
    ].join("\n");

    const snap = synthesizeSystemTopology({
      projectId: "proj-1",
      projectName: "Shop",
      hasMonitoringHook: false,
      repoPaths: ["infra/index.ts"],
      repoFiles: [{ path: "infra/index.ts", content: infraCode }],
      workspaceOverlayPaths: ["infra/index.ts"],
      studioAgents: [],
      productionRuns: [],
      incidents: [],
      mcps: [],
      latestRelease: null,
    });
    expect(snap.workspaceOverlayPaths).toEqual(["infra/index.ts"]);
    const apiNode = snap.nodes.find((n) => n.id === "service:orders-api");
    const dbNode = snap.nodes.find((n) => n.id === "datastore:orders-postgres");
    expect(apiNode?.source).toBe("workspace");
    expect(dbNode?.source).toBe("workspace");
    expect(
      snap.edges.find(
        (e) => e.from === "service:orders-api" && e.to === "datastore:orders-postgres",
      ),
    ).toMatchObject({ label: "dependsOn" });
  });

  test("overlays live healthy OTLP observedServices and observedEdges onto topology nodes & datastores", () => {
    const snap = synthesizeSystemTopology({
      projectId: "proj-live",
      projectName: "Shop",
      hasMonitoringHook: true,
      repoPaths: ["apps/web-api/index.ts", "packages/db/migrations/0001.sql"],
      repoFiles: [],
      observedServices: [
        {
          name: "web-api",
          version: "1.4.2",
          environment: "production",
          runs: 42,
          errors: 0,
          avgDurationMs: 18,
          lastSeenAt: "2026-12-06T12:00:00.000Z",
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
          lastSeenAt: "2026-12-06T12:00:00.000Z",
        },
      ],
      studioAgents: [],
      productionRuns: [],
      incidents: [],
      mcps: [],
      latestRelease: null,
    });

    const web = snap.nodes.find((n) => n.id === "service:web-api");
    expect(web).toMatchObject({
      health: "healthy",
      version: "1.4.2",
      environment: "production",
      metrics: { runs: 42, errors: 0, avgDurationMs: 18 },
    });
    const pg = snap.nodes.find((n) => n.id === "datastore:postgres");
    expect(pg?.health).toBe("healthy");
    const dbEdge = snap.edges.find(
      (e) => e.from === "service:web-api" && e.to === "datastore:postgres",
    );
    expect(dbEdge?.inferred).toBeUndefined();
    expect(dbEdge?.label).toBe("postgresql · 4 ms");
  });

  test.each([
    {
      name: "links nested monorepo agent and workflow explicitly to owning service by path prefix",
      repoPaths: [
        "apps/forms-admin/package.json",
        "apps/assistant-api/package.json",
        "apps/assistant-api/src/mastra/agents/anna/config.ts",
        "apps/assistant-api/src/mastra/workflows/search-overview.ts",
      ],
      repoFiles: [
        {
          path: "apps/assistant-api/src/mastra/agents/anna/config.ts",
          content:
            'import { agentConfig } from "@mastra/core/agent"; export default agentConfig({ id: "anna", name: "Anna" });',
        },
        {
          path: "apps/assistant-api/src/mastra/workflows/search-overview.ts",
          content:
            'import { createStep, createWorkflow } from "@mastra/core/workflows"; const s = createStep({ id: "fetch", execute: async () => ({}) }); export const wf = createWorkflow({ id: "search-overview" }).then(s).commit();',
        },
      ],
      expectedOwner: "service:assistant-api",
      expectedInferred: undefined,
    },
    {
      name: "falls back to primary service with inferred flag when agent lives at root src/mastra",
      repoPaths: ["apps/forms-admin/package.json", "src/mastra/agents/anna/config.ts"],
      repoFiles: [
        {
          path: "src/mastra/agents/anna/config.ts",
          content:
            'import { agentConfig } from "@mastra/core/agent"; export default agentConfig({ id: "anna", name: "Anna" });',
        },
      ],
      expectedOwner: "service:forms-admin",
      expectedInferred: true,
    },
  ])(
    "service-to-agent structural edge resolution: $name",
    ({ repoPaths, repoFiles, expectedOwner, expectedInferred }) => {
      const snap = synthesizeSystemTopology({
        projectId: "proj-adac",
        projectName: "ADAC Astro",
        hasMonitoringHook: false,
        repoPaths,
        repoFiles,
        studioAgents: [],
        productionRuns: [],
        incidents: [],
        mcps: [],
        latestRelease: null,
      });
      const agentEdge = snap.edges.find((e) => e.to === "agent:anna");
      expect(agentEdge?.from).toBe(expectedOwner);
      expect(agentEdge?.inferred).toBe(expectedInferred);
    },
  );
});
