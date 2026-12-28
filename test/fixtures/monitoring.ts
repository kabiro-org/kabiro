import { createMonitoringController } from "../../apps/kabiro/src/integrations/monitoring/controller";
import type { MonitoringRateLimiter } from "../../apps/kabiro/src/integrations/monitoring/rate-limit";
import { createMonitoringRoutes } from "../../apps/kabiro/src/integrations/monitoring/routes";
import { openOwnedDatabase, seedProjectGraph, uid } from "./integration-helpers";

export async function monitoringFixture(options: { rateLimiter?: MonitoringRateLimiter } = {}) {
  const ownedDb = await openOwnedDatabase();
  const { database } = ownedDb;
  const [userId, projectId, hookId] = [uid(), uid(), uid()];
  const controller = createMonitoringController(
    database,
    "https://kabiro.example",
    options.rateLimiter ? { rateLimiter: options.rateLimiter } : undefined,
  );
  const routes = createMonitoringRoutes(controller);
  const dispose = () => ownedDb.dispose();
  try {
    await seedProjectGraph(database.client, {
      userId,
      userName: "Owned Signals Manager",
      email: `${userId}@monitoring.test`,
      admin: true,
      projectId,
      projectSlug: `monitoring-${projectId}`,
      projectName: "Owned Signals Project",
      repositoryUrl: "https://forge.example/owned/monitoring.git",
      membership: false,
    });
    const saved = await controller.save(projectId, userId, {
      id: hookId,
      name: "Owned Signals",
      enabled: true,
    });
    if (!saved.url) throw new Error("Owned webhook URL missing");
    const url = saved.url;
    async function receive(fingerprint = "invoice-error") {
      const res = await routes.intake(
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
      if (res?.status !== 202) throw new Error("Owned webhook delivery failed");
      const [row] = await database.client<
        { id: string }[]
      >`SELECT id FROM kabiro.monitoring_incident WHERE hook_id=${hookId} ORDER BY received_at DESC,id DESC LIMIT 1`;
      if (!row) throw new Error("Owned incident missing");
      return row.id;
    }
    return {
      database,
      userId,
      projectId,
      hookId,
      url,
      controller,
      routes,
      receive,
      dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}
