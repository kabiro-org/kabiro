import { createMCPConnections } from "../../apps/kabiro/src/integrations/mcp/connections";
import { createMonitoringController } from "../../apps/kabiro/src/integrations/monitoring/controller";
import type { MonitoringRateLimiter } from "../../apps/kabiro/src/integrations/monitoring/rate-limit";
import { createMonitoringRoutes } from "../../apps/kabiro/src/integrations/monitoring/routes";
import {
  createMockMcpToolHandler,
  openOwnedDatabase,
  seedMcpSource,
  seedProjectGraph,
  uid,
} from "./integration-helpers";

export async function monitoringFixture(
  options: { readIssue?: (id: string) => string; rateLimiter?: MonitoringRateLimiter } = {},
) {
  const ownedDb = await openOwnedDatabase();
  const { database } = ownedDb;
  const [userId, projectId, hookId] = [uid(), uid(), uid()];
  let calls = 0;
  const handler = await createMockMcpToolHandler("Owned monitoring source", {
    toolName: "read_issue",
    description: "Read one monitoring incident by its exact issue identifier.",
    withIdArg: true,
    respond: (args) => {
      calls++;
      return (
        options.readIssue?.(String(args["id"])) ??
        `Owned issue ${args["id"]}: invoice is null at src/invoice.ts:1`
      );
    },
  });
  const mcp = createMCPConnections(
    database,
    {
      configured: false,
      read: async () => undefined,
      put: async () => {
        throw new Error("No credentials");
      },
    },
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
    await ownedDb.dispose();
  };
  const addSource = (scope: "personal" | "project") =>
    seedMcpSource(database, mcp, userId, {
      scope,
      ...(scope === "project" && { projectId }),
      endpoint: "https://owned.example/mcp",
    });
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
