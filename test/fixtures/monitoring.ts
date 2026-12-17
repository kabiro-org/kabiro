import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import { normalizeMCPTools } from "../../apps/kabiro/src/integrations/mcp/controller-library";
import { createMonitoringController } from "../../apps/kabiro/src/integrations/monitoring/controller";
import type { MonitoringRateLimiter } from "../../apps/kabiro/src/integrations/monitoring/rate-limit";
import { createMonitoringRoutes } from "../../apps/kabiro/src/integrations/monitoring/routes";
import { seedProjectGraph, uid } from "./integration-helpers";
import { kabiroProcess } from "./kabiro-process";

export async function monitoringFixture(
  options: { readIssue?: (id: string) => string; rateLimiter?: MonitoringRateLimiter } = {},
) {
  const host = await kabiroProcess();
  const database = host.connect();
  const [userId, projectId, hookId] = [uid(), uid(), uid()];
  let calls = 0;
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "Owned monitoring source", version: "1" });
    server.registerTool(
      "read_issue",
      {
        description: "Read one monitoring incident by its exact issue identifier.",
        inputSchema: z.object({ id: z.string() }),
        annotations: { readOnlyHint: true },
      },
      async ({ id }) => {
        calls++;
        return {
          content: [
            {
              type: "text",
              text:
                options.readIssue?.(id) ?? `Owned issue ${id}: invoice is null at src/invoice.ts:1`,
            },
          ],
        };
      },
    );
    return server;
  });
  const mcp = createMCPConnections(
    database,
    {
      configured: false,
      read: async () => undefined,
      create: async () => {
        throw new Error("The owned public source has no credentials");
      },
    },
    "owned-monitoring-secret",
    "https://kabiro.example",
    (url, init) => handler.fetch(new Request(url, init)),
  );
  const controller = createMonitoringController(
    database,
    "owned-monitoring-secret",
    "https://kabiro.example",
    () => {},
    options.rateLimiter ? { rateLimiter: options.rateLimiter } : undefined,
  );
  const routes = createMonitoringRoutes(controller);
  const dispose = async () => {
    await handler.close();
    await database.client.end();
    await host.dispose();
  };
  async function addSource(scope: "personal" | "project") {
    const [id, revisionId] = [uid(), uid()];
    await mcp.library.save(
      {
        libraryId: id,
        revisionId,
        expectedRevision: 0,
        scope,
        ...(scope === "project" ? { projectId } : {}),
        content: {
          name: `Owned ${scope} monitoring source`,
          description: "Owned monitoring fixture",
          endpoint: "https://owned.example/mcp",
          provider: "custom",
          authentication: "none",
          roles: ["planning", "build"],
        },
      },
      userId,
    );
    await mcp.connect(id, userId, { commandId: uid(), revisionId, expectedVersion: 0 });
    const full = await database.db.transaction((tx) => mcp.library.connectionIn(tx, id));
    const tool = normalizeMCPTools(full.tools)[0];
    if (!tool) throw new Error("Owned source tool missing");
    await mcp.library.review(id, userId, [{ name: tool.name, digest: tool.digest }]);
    return { id, revisionId };
  }
  try {
    await seedProjectGraph(database.client, {
      userId,
      userName: "Owned Autofix manager",
      email: `${userId}@monitoring.test`,
      admin: true,
      projectId,
      projectSlug: `monitoring-${projectId}`,
      projectName: "Owned Autofix Project",
      repositoryUrl: "https://forge.example/owned/monitoring.git",
      membership: false,
    });
    const source = await addSource("project");
    const saved = await controller.save(projectId, userId, {
      id: hookId,
      commandId: uid(),
      expectedVersion: 0,
      name: "Owned Autofix",
      connectionIds: [source.id],
      enabled: true,
    });
    if (!saved.url) throw new Error("Owned webhook URL missing");
    const url = saved.url;
    async function receive(fingerprint = "invoice-error") {
      const response = await routes.intake(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "Invoice exception",
            fingerprint,
            url: "https://owned.example/issues/42",
            context: { stack: "src/invoice.ts:1" },
          }),
        }),
      );
      if (response?.status !== 202) throw new Error("Owned webhook delivery failed");
      const [row] = await database.client<{ id: string }[]>`
        SELECT id FROM kabiro.monitoring_incident WHERE hook_id=${hookId} ORDER BY received_at DESC,id DESC LIMIT 1`;
      if (!row) throw new Error("Owned incident missing");
      return row.id;
    }
    return {
      database,
      userId,
      projectId,
      hookId,
      source,
      url,
      mcp,
      controller,
      routes,
      addSource,
      receive,
      sourceCalls: () => calls,
      dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}
