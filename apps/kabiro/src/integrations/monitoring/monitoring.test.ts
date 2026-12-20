import { describe, expect, test } from "bun:test";
import { monitoringSourceAvailable } from "#domain/monitoring";
import type { MCPLibraryView } from "#domain/skills-and-mcp";
import { fixtureValue } from "../../../../../test/fixtures/value";
import type { createMonitoringController } from "./controller";
import { mergeObservedOtelTopology, parseOtlpTraces, redactOtelText } from "./otel";
import { monitoringSignals } from "./payload";
import {
  createMonitoringRateLimiter,
  MONITORING_RATE_LIMIT_MAX_REQUESTS,
  MONITORING_RATE_LIMIT_WINDOW_MS,
} from "./rate-limit";
import { createMonitoringRoutes } from "./routes";

const attr = (key: string, val: string) => ({ key, value: { stringValue: val } });
const span = (
  traceId: string,
  spanId: string,
  name: string,
  attributes: ReturnType<typeof attr>[],
  opts: { parentSpanId?: string; endNs?: string; status?: { code: number; message?: string } } = {},
) => ({
  traceId,
  spanId,
  name,
  startTimeUnixNano: "1700000000000000000",
  endTimeUnixNano: opts.endNs ?? "1700000000045000000",
  attributes,
  ...(opts.parentSpanId ? { parentSpanId: opts.parentSpanId } : {}),
  ...(opts.status ? { status: opts.status } : {}),
});
const firstSignal = (input: unknown) => fixtureValue(monitoringSignals(input)[0], "firstSignal");

describe("OTLP intake, payload parsing, sources, routes, and rate limiter", () => {
  test("redacts PII/secrets, extracts error signals, and merges service topology", () => {
    const cleaned = redactOtelText(
      "User max@example.de sent Bearer eyJhbGciOiJIUzI1NiJ9 and sk-live_1234567890abcdef to https://api.example.com/v1?api_key=secret123",
    );
    for (const s of [
      "max@example.de",
      "eyJhbGciOiJIUzI1NiJ9",
      "sk-live_1234567890abcdef",
      "secret123",
    ])
      expect(cleaned).not.toContain(s);
    for (const m of [
      "[redacted-email]",
      "Bearer [redacted-token]",
      "[redacted-key]",
      "?[redacted-query]",
    ])
      expect(cleaned).toContain(m);

    const err = parseOtlpTraces({
      resourceSpans: [
        {
          resource: {
            attributes: [
              attr("service.name", "demo"),
              attr("service.version", "v2.4"),
              attr("deployment.environment.name", "production"),
            ],
          },
          scopeSpans: [
            {
              spans: [
                span("t1", "s1", "GET /checkout", [attr("http.route", "/checkout")], {
                  status: { code: 2, message: "Payment 503" },
                }),
              ],
            },
          ],
        },
      ],
    });
    expect(err.signals).toHaveLength(1);
    expect(err.signals[0]?.title).toContain("Payment 503");

    const topo = parseOtlpTraces({
      resourceSpans: [
        {
          resource: {
            attributes: [
              attr("service.name", "web-api"),
              attr("service.version", "1.4.2"),
              attr("deployment.environment.name", "production"),
            ],
          },
          scopeSpans: [
            {
              spans: [
                span("t2", "sp-web", "GET /orders", [attr("http.route", "/orders")], {
                  status: { code: 1 },
                }),
                span("t2", "sp-db", "SELECT", [attr("db.system", "postgresql")], {
                  parentSpanId: "sp-web",
                  status: { code: 1 },
                }),
              ],
            },
          ],
        },
        {
          resource: { attributes: [attr("service.name", "billing-worker")] },
          scopeSpans: [
            {
              spans: [
                span("t2", "sp-w", "charge", [attr("messaging.system", "redis")], {
                  parentSpanId: "sp-web",
                  status: { code: 1 },
                }),
              ],
            },
          ],
        },
      ],
    });
    expect([topo.signals.length, topo.serviceTelemetry.services.length]).toEqual([0, 2]);
    for (const edge of [
      { fromService: "web-api", toTarget: "postgres", targetKind: "datastore", kind: "uses" },
      { fromService: "web-api", toTarget: "billing-worker", targetKind: "service", kind: "calls" },
      { fromService: "billing-worker", toTarget: "redis", targetKind: "datastore", kind: "uses" },
    ])
      expect(topo.serviceTelemetry.edges).toContainEqual(expect.objectContaining(edge));
    expect(
      mergeObservedOtelTopology(topo.serviceTelemetry, topo.serviceTelemetry).services.find(
        (s) => s.name === "web-api",
      )?.runs,
    ).toBe(2);
  });

  test("normalizes grouped alerts & generic payloads, coalesces fingerprints, and redacts/bounds context", () => {
    const grouped = monitoringSignals({
      alerts: [
        {
          fingerprint: "a",
          summary: "App error",
          url: "https://errors.example/issues/42?token=secret",
        },
        { fingerprint: "b", title: "Bad", status: "resolved" },
      ],
    });
    expect([grouped.length, grouped[0]?.reference, grouped[1]?.ignored]).toEqual([
      2,
      "https://errors.example/issues/42",
      true,
    ]);
    expect(() => monitoringSignals({ alerts: Array.from({ length: 21 }, () => ({})) })).toThrow(
      "20",
    );
    expect(() => monitoringSignals([])).toThrow("JSON object");

    const generic = firstSignal({
      title: "Invoice",
      context: { token: "secret", user: { name: "Private" }, stack: "x".repeat(100_000) },
      callback: "https://internal.invalid",
      projectId: "nope",
    });
    expect(generic.context.length).toBeLessThanOrEqual(16_000);
    for (const leaked of ["secret", "Private", "nope", "internal"])
      expect(generic.context).not.toContain(leaked);
    expect(firstSignal({ title: "Recovered", status: "ok" }).ignored).toBe(true);

    const fb = { title: "Feedback", body: { text: "Exports", token: "private" } };
    const fb1 = firstSignal(fb);
    expect([fb1.context.includes("Exports"), fb1.context.includes("private")]).toEqual([
      true,
      false,
    ]);
    expect(firstSignal({ ...fb, timestamp: "later" }).fingerprint).toBe(fb1.fingerprint);
    expect(firstSignal({ ...fb, body: { text: "Search" } }).fingerprint).not.toBe(fb1.fingerprint);
    expect(firstSignal({ ...fb, id: "42" }).fingerprint).toBe(
      firstSignal({ title: "Other", id: "42" }).fingerprint,
    );

    const bounded = firstSignal({
      title: "Req",
      request: "x".repeat(3_000),
      context: { Request: "https://s.example/fb?token=priv#priv" },
    });
    expect([
      JSON.parse(bounded.context).payload.request.length,
      JSON.parse(bounded.context).context.Request,
    ]).toEqual([2_000, "https://s.example/fb"]);
  });

  test("monitoringSourceAvailable, routes, and rate limiter enforce isolation and bounds", async () => {
    const base = {
      id: "source",
      scope: "project" as const,
      projectId: "p1",
      ownerId: null,
      editable: true,
      current: {
        id: "r1",
        revision: 1,
        digest: "a".repeat(64),
        content: {
          name: "M",
          description: "",
          endpoint: "https://s.example/mcp",
          provider: "custom" as const,
          authentication: "oauth" as const,
          roles: ["planning" as const, "build" as const],
        },
      },
      connection: {
        id: "source",
        revisionId: "r1",
        state: "ready" as const,
        version: 1,
        tools: [],
        allowedTools: ["read"],
        projectGrants: [] as string[],
        editable: true,
      },
    } satisfies MCPLibraryView["entries"][number];
    const shared = { ...base, scope: "system" as const, projectId: null };
    const cases: Array<[MCPLibraryView["entries"][number], string, boolean]> = [
      [base, "p1", true],
      [base, "p2", false],
      [{ ...base, scope: "personal" }, "p1", false],
      [{ ...base, connection: null }, "p1", false],
      [{ ...base, connection: { ...base.connection, state: "reconnect" } }, "p1", false],
      [{ ...base, connection: { ...base.connection, allowedTools: [] } }, "p1", false],
      [shared, "p1", false],
      [{ ...shared, connection: { ...base.connection, projectGrants: ["p1"] } }, "p1", true],
      [{ ...base, current: { ...base.current, id: "other" } }, "p1", false],
    ];
    for (const [entry, pid, ok] of cases) expect(monitoringSourceAvailable(entry, pid)).toBe(ok);

    const [id, key, preview] = [
      crypto.randomUUID(),
      "a".repeat(43),
      { projectId: crypto.randomUUID() },
    ];
    const [received, otel]: [unknown[][], unknown[][]] = [[], []];
    const routes = createMonitoringRoutes({
      authenticate: async (h: string, s: string) => (h === id && s === key ? preview : null),
      receive: async (...a: unknown[]) => {
        received.push(a);
        return { limited: false, accepted: 1, duplicates: 0, ignored: 0 };
      },
      receiveOtel: async (...a: unknown[]) => {
        otel.push(a);
        return { limited: false, servicesObserved: 2, incidentsAccepted: 0 };
      },
    } as unknown as ReturnType<typeof createMonitoringController>);
    const post = (path: string, payload: string, extra?: Record<string, string>) =>
      routes.intake(
        new Request(`https://kabiro.test${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...extra },
          body: payload,
        }),
      );
    const body = JSON.stringify({ title: "Req", id: "1" });
    const res = await post(`/hooks/inputs/${id}/${key}`, body);
    expect([res?.status, res?.headers.get("cache-control"), received[0]?.[3]]).toEqual([
      202,
      "no-store",
      preview,
    ]);
    expect(
      (await post(`/hooks/inputs/${id}/${key}`, body, { origin: "https://kabiro.test" }))?.status,
    ).toBe(404);
    expect(
      (await post(`/hooks/inputs/${id}/${key}/v1/traces`, JSON.stringify({ resourceSpans: [] })))
        ?.status,
    ).toBe(200);
    expect(otel[0]?.[3]).toEqual(preview);

    let clock = 1_700_000_000_000;
    const limiter = createMonitoringRateLimiter({
      windowMs: MONITORING_RATE_LIMIT_WINDOW_MS,
      maxRequests: MONITORING_RATE_LIMIT_MAX_REQUESTS,
      maxEntries: 3,
      now: () => clock,
    });
    for (let i = 0; i < MONITORING_RATE_LIMIT_MAX_REQUESTS; i++)
      expect(limiter.consume("a")).toBe(true);
    expect([limiter.consume("a"), limiter.consume("b")]).toEqual([false, true]);
    clock += MONITORING_RATE_LIMIT_WINDOW_MS;
    expect([limiter.snapshot("a")?.current, limiter.consume("a")]).toEqual([false, true]);
    limiter.consume("c");
    limiter.consume("d");
    expect(limiter.size).toBeLessThanOrEqual(3);
    limiter.reset();
    expect(limiter.size).toBe(0);
  });
});
