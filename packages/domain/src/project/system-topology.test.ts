import { describe, expect, test } from "bun:test";
import {
  generateBlueprintPulumiFiles,
  layoutSystemTopologyGraph,
  parsePulumiInfraResources,
  SYSTEM_COMPONENT_CATALOG,
  SYSTEM_NODE_HEIGHT,
  SYSTEM_NODE_WIDTH,
  synthesizeSystemTopology,
} from "./system-topology";

describe("system topology synthesis & layout", () => {
  test("synthesizes repo services, datastores, Mastra agents/workflows, MCPs, release, and OTLP health", () => {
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

    expect(snap.nodes.some((n) => n.id === "datastore:postgres")).toBe(true);
    expect(snap.nodes.some((n) => n.id === "release:1.4.2")).toBe(true);
    expect(snap.edges.some((e) => e.from === "agent:refund-agent" && e.to === "mcp:mcp-1")).toBe(
      true,
    );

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

  test("parsePulumiInfraResources extracts services, datastores, dependsOn edges, and layout honors custom positions", () => {
    const parsed = parsePulumiInfraResources([
      {
        path: "infra/index.ts",
        content: [
          'const primaryDb = new aws.rds.Instance("orders-postgres", { engine: "postgres" });',
          'const apiSvc = new aws.ecs.Service("orders-api", { desiredCount: 2 }, { dependsOn: [primaryDb] });',
        ].join("\n"),
      },
    ]);
    expect(parsed.nodes.map((n) => `${n.kind}:${n.label}`)).toEqual([
      "datastore:orders-postgres",
      "service:orders-api",
    ]);
    expect(parsed.edges).toEqual([
      { from: "service:orders-api", to: "datastore:orders-postgres", label: "dependsOn" },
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

  test.each([
    { provider: "hetzner" as const, expectedPkg: "@pulumi/hcloud", expectedCtor: "hcloud.Server" },
    { provider: "aws" as const, expectedPkg: "@pulumi/aws", expectedCtor: "aws.rds.Instance" },
    {
      provider: "kubernetes" as const,
      expectedPkg: "@pulumi/kubernetes",
      expectedCtor: "k8s.apps.v1.Deployment",
    },
    {
      provider: "cloudflare" as const,
      expectedPkg: "@pulumi/cloudflare",
      expectedCtor: "cloudflare.WorkersScript",
    },
    {
      provider: "gcp" as const,
      expectedPkg: "@pulumi/gcp",
      expectedCtor: "gcp.sql.DatabaseInstance",
    },
    {
      provider: "azure" as const,
      expectedPkg: "@pulumi/azure-native",
      expectedCtor: "azure.app.ContainerApp",
    },
  ])(
    "generateBlueprintPulumiFiles emits real Pulumi TypeScript for $provider with wired dependencies",
    ({ provider, expectedPkg, expectedCtor }) => {
      const files = generateBlueprintPulumiFiles({
        projectSlug: "shop",
        provider,
        components: [
          {
            id: "bp:db",
            catalogId: "postgres",
            kind: "datastore",
            name: "Orders DB",
            size: "medium",
            connectsTo: [],
          },
          {
            id: "bp:api",
            catalogId: "web-service",
            kind: "service",
            name: "Orders API",
            port: 3000,
            replicas: 2,
            connectsTo: ["bp:db"],
          },
        ],
      });
      expect(files.map((f) => f.path)).toEqual([
        "infra/Pulumi.yaml",
        "infra/package.json",
        "infra/index.ts",
      ]);
      expect(files[1]?.content).toContain(expectedPkg);
      expect(files[2]?.content).toContain(expectedCtor);
      expect(files[2]?.content).toContain("dependsOn: [ordersDB]");
      expect(files[2]?.content).toContain("KABIRO_OTEL_ENDPOINT");
    },
  );
});
