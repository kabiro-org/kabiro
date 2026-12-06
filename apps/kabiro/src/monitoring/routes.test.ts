import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { createMonitoringController } from "./controller";
import { createMonitoringRoutes } from "./routes";

test("Inputs retain both external webhook URLs but no HTTP settings API or browser intake", async () => {
  const id = crypto.randomUUID(),
    key = "a".repeat(43);
  const received: unknown[][] = [];
  const routes = createMonitoringRoutes({
    authenticate: async (hook: string, secret: string) => hook === id && secret === key,
    async receive(...args: unknown[]) {
      received.push(args);
      return { limited: false, accepted: 1, duplicates: 0, ignored: 0 };
    },
  } as unknown as ReturnType<typeof createMonitoringController>);
  expect(routes).not.toHaveProperty("settings");
  const body = JSON.stringify({ title: "Owned external request", id: "owned-request" });
  for (const kind of ["inputs", "monitoring"]) {
    const response = await routes.intake(
      new Request(`https://kabiro.test/hooks/${kind}/${id}/${key}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    );
    expect(response?.status).toBe(202);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("referrer-policy")).toBe("no-referrer");
  }
  expect(received).toHaveLength(2);
  expect(received[0]?.slice(0, 3)).toEqual([
    id,
    key,
    createHash("sha256").update(body).digest("hex"),
  ]);
  expect(
    (
      await routes.intake(
        new Request(`https://kabiro.test/hooks/inputs/${id}/${key}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://kabiro.test" },
          body,
        }),
      )
    )?.status,
  ).toBe(404);
  expect(received).toHaveLength(2);
  expect(
    await routes.intake(new Request(`https://kabiro.test/api/projects/${id}/inputs`)),
  ).toBeUndefined();
});

test("Monitoring OTLP traces endpoint accepts deploy-scoped Bearer tokens without path secrets", async () => {
  const id = crypto.randomUUID();
  const bearer = "deploy-otel-token-1234567890abcdef";
  const otelCalls: unknown[][] = [];
  const routes = createMonitoringRoutes({
    authenticate: async () => false,
    authenticateDeployOtel: async (hook: string, token: string) => hook === id && token === bearer,
    async receiveOtel(...args: unknown[]) {
      otelCalls.push(args);
      return { limited: false, tracesAccepted: 2, incidentsAccepted: 0 };
    },
  } as unknown as ReturnType<typeof createMonitoringController>);

  const okRes = await routes.intake(
    new Request(`https://kabiro.test/hooks/monitoring/${id}/v1/traces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({ resourceSpans: [] }),
    }),
  );
  expect(okRes?.status).toBe(200);
  expect(otelCalls).toHaveLength(1);
  expect(otelCalls[0]?.[4]).toBe("deploy-bearer");

  const deniedRes = await routes.intake(
    new Request(`https://kabiro.test/hooks/monitoring/${id}/v1/traces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token-1234567890abcdef",
      },
      body: JSON.stringify({ resourceSpans: [] }),
    }),
  );
  expect(deniedRes?.status).toBe(404);
});
