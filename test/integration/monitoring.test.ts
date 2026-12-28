import { describe, expect, test } from "bun:test";
import type { createMonitoringRoutes } from "../../apps/kabiro/src/integrations/monitoring/routes";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { monitoringFixture } from "../fixtures/monitoring";

const postJson = (
  routes: ReturnType<typeof createMonitoringRoutes>,
  url: string,
  body: unknown,
  extra: RequestInit = {},
) =>
  routes.intake(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...extra,
    }),
  );

describe("monitoring", () => {
  test("webhooks dedup, redact secrets, reject origins, rotate keys, and ingest OTLP traces", () =>
    withOwnedResource(monitoringFixture, async (f) => {
      const alert = {
        title: "Application exception",
        fingerprint: "owned-defect",
        context: { stack: "src/invoice.ts:17", token: "must-not-persist" },
      };
      expect((await postJson(f.routes, f.url, alert))?.status).toBe(202);
      expect((await postJson(f.routes, f.url, alert))?.status).toBe(202);
      expect(
        (
          await postJson(f.routes, f.url, alert, {
            headers: { "content-type": "application/json", origin: "https://evil.example" },
          })
        )?.status,
      ).toBe(404);

      const view = await f.controller.view(f.projectId, f.userId);
      expect(view.incidents).toHaveLength(1);
      expect(view.incidents[0]?.occurrences).toBe(2);
      const [stored] = await f.database.client<
        { context: string }[]
      >`SELECT context FROM kabiro.monitoring_incident WHERE hook_id=${f.hookId}`;
      expect(stored?.context).not.toContain("must-not-persist");

      // Key rotation disables hook and invalidates previous URL
      const rotated = await f.controller.change(f.projectId, f.hookId, f.userId, "rotate");
      expect(rotated.url).toBeTruthy();
      expect((await postJson(f.routes, f.url, alert))?.status).toBe(404);
      expect((await postJson(f.routes, rotated.url as string, alert))?.status).toBe(404);

      // Re-enabling accepts OTLP/HTTP-JSON traces & updates observed topology
      await f.controller.save(f.projectId, f.userId, {
        id: f.hookId,
        name: "Owned Signals",
        enabled: true,
      });
      const otlpRes = await postJson(f.routes, `${rotated.url}/v1/traces`, {
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: "service.name", value: { stringValue: "billing-api" } }],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: "a".repeat(32),
                    spanId: "b".repeat(16),
                    name: "POST /charge",
                    startTimeUnixNano: "1733475600000000000",
                    endTimeUnixNano: "1733475600050000000",
                    status: { code: 2, message: "500 timeout" },
                  },
                ],
              },
            ],
          },
        ],
      });
      expect(otlpRes?.status).toBe(200);
      const [proj] = await f.database.client<
        { otelTopology: { services?: Array<{ name: string }> } | null }[]
      >`SELECT otel_topology AS "otelTopology" FROM kabiro.project WHERE id=${f.projectId}`;
      expect(proj?.otelTopology?.services?.some((s) => s.name === "billing-api")).toBe(true);
    }));
});
