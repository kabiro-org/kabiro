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

const otlpAttr = (
  key: string,
  val: string | number,
  kind: "stringValue" | "intValue" | "doubleValue" = "stringValue",
) => ({ key, value: { [kind]: val } });

const resourceSpan = (attrs: ReturnType<typeof otlpAttr>[], spans: Record<string, unknown>[]) => ({
  resource: { attributes: attrs },
  scopeSpans: [{ spans }],
});

const otlpSpan = (
  traceId: string,
  spanId: string,
  name: string,
  attributes: ReturnType<typeof otlpAttr>[],
  opts: {
    parentSpanId?: string;
    startNs?: string;
    endNs?: string;
    status?: { code: number; message?: string };
  } = {},
) => ({
  traceId,
  spanId,
  ...(opts.parentSpanId ? { parentSpanId: opts.parentSpanId } : {}),
  name,
  startTimeUnixNano: opts.startNs ?? "1700000000000000000",
  endTimeUnixNano: opts.endNs ?? "1700000001000000000",
  ...(opts.status ? { status: opts.status } : {}),
  attributes,
});

const firstSignal = (input: unknown) => fixtureValue(monitoringSignals(input)[0], "firstSignal");

describe("OpenTelemetry OTLP/HTTP JSON intake", () => {
  test("redacts PII/secrets, extracts error signals, and aggregates observed service topology", () => {
    const cleaned = redactOtelText(
      "User max@example.de sent Bearer eyJhbGciOiJIUzI1NiJ9 and sk-live_1234567890abcdef to https://api.example.com/v1?api_key=secret123",
    );
    for (const secret of [
      "max@example.de",
      "eyJhbGciOiJIUzI1NiJ9",
      "sk-live_1234567890abcdef",
      "secret123",
    ])
      expect(cleaned).not.toContain(secret);
    for (const marker of [
      "[redacted-email]",
      "Bearer [redacted-token]",
      "[redacted-key]",
      "?[redacted-query]",
    ])
      expect(cleaned).toContain(marker);

    const payload = {
      resourceSpans: [
        resourceSpan(
          [
            otlpAttr("service.name", "demo-assistant"),
            otlpAttr("service.version", "v2.4"),
            otlpAttr("deployment.environment.name", "production"),
          ],
          [
            otlpSpan(
              "bbb222",
              "s3",
              "GET /api/checkout",
              [otlpAttr("http.route", "/api/checkout")],
              {
                endNs: "1700000000500000000",
                status: { code: 2, message: "Upstream payment gateway 503" },
              },
            ),
          ],
        ),
      ],
    };

    const parsed = parseOtlpTraces(payload);
    expect(parsed.signals).toHaveLength(1);
    expect(parsed.signals[0]?.title).toContain("Upstream payment gateway 503");
    expect(JSON.parse(parsed.signals[0]?.context ?? "{}")).toMatchObject({
      service: "demo-assistant",
      version: "v2.4",
      environment: "production",
    });

    const svcAttrs = (name: string) => [
      otlpAttr("service.name", name),
      otlpAttr("service.version", "1.4.2"),
      otlpAttr("deployment.environment.name", "production"),
    ];
    const topo = parseOtlpTraces({
      resourceSpans: [
        resourceSpan(svcAttrs("web-api"), [
          otlpSpan("live-1", "sp-web", "GET /orders", [otlpAttr("http.route", "/orders")], {
            endNs: "1700000000045000000",
            status: { code: 1 },
          }),
          otlpSpan("live-1", "sp-db", "SELECT orders", [otlpAttr("db.system", "postgresql")], {
            parentSpanId: "sp-web",
            startNs: "1700000000005000000",
            endNs: "1700000000012000000",
            status: { code: 1 },
          }),
        ]),
        resourceSpan(svcAttrs("billing-worker"), [
          otlpSpan(
            "live-1",
            "sp-worker",
            "charge.invoice",
            [otlpAttr("messaging.system", "redis")],
            {
              parentSpanId: "sp-web",
              startNs: "1700000000015000000",
              endNs: "1700000000035000000",
              status: { code: 1 },
            },
          ),
        ]),
      ],
    });
    expect(topo.signals).toHaveLength(0);
    expect(topo.serviceTelemetry.services).toHaveLength(2);
    expect(topo.serviceTelemetry.services).toContainEqual(
      expect.objectContaining({
        name: "web-api",
        version: "1.4.2",
        environment: "production",
        runs: 1,
        errors: 0,
        avgDurationMs: 45,
      }),
    );
    for (const edge of [
      { fromService: "web-api", toTarget: "postgres", targetKind: "datastore", kind: "uses" },
      { fromService: "web-api", toTarget: "billing-worker", targetKind: "service", kind: "calls" },
      { fromService: "billing-worker", toTarget: "redis", targetKind: "datastore", kind: "uses" },
    ])
      expect(topo.serviceTelemetry.edges).toContainEqual(expect.objectContaining(edge));

    const merged = mergeObservedOtelTopology(topo.serviceTelemetry, topo.serviceTelemetry);
    expect(merged.services.find((s) => s.name === "web-api")?.runs).toBe(2);
  });
});

describe("monitoringSignals payload parsing and redaction", () => {
  test("normalizes generic JSON & grouped alerts, coalesces fingerprints, and redacts/bounds payloads", () => {
    const grouped = monitoringSignals({
      alerts: [
        {
          fingerprint: "a",
          summary: "Application error",
          url: "https://errors.example/issues/42?token=private",
        },
        {
          fingerprint: "b",
          title: "Bad response",
          status: "resolved",
        },
      ],
    });
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.title).toBe("Application error");
    expect(grouped[0]?.reference).toBe("https://errors.example/issues/42");
    expect(grouped[1]?.ignored).toBe(true);
    expect(grouped[0]?.fingerprint).not.toBe(grouped[1]?.fingerprint);
    expect(() => monitoringSignals({ alerts: Array.from({ length: 21 }, () => ({})) })).toThrow(
      "20",
    );

    const generic = firstSignal({
      title: "Invalid invoice",
      context: { token: "secret", user: { name: "Private person" }, stack: "x".repeat(100_000) },
      callback: "https://internal.invalid",
      projectId: "must-not-route",
      state: "firing",
    });
    expect(generic.context.length).toBeLessThanOrEqual(16_000);
    for (const leaked of ["secret", "Private person", "must-not-route", "internal"])
      expect(generic.context).not.toContain(leaked);
    expect(firstSignal({ title: "Recovered", status: "ok" }).ignored).toBe(true);
    expect(() => monitoringSignals([])).toThrow("JSON object");

    const fb = { title: "Product feedback", body: { text: "Improve exports", token: "private" } };
    const fb1 = firstSignal(fb);
    expect(fb1.context).toContain("Improve exports");
    expect(fb1.context).not.toContain("private");
    expect(firstSignal({ ...fb, timestamp: "later" }).fingerprint).toBe(fb1.fingerprint);
    expect(firstSignal({ ...fb, body: { text: "Improve search" } }).fingerprint).not.toBe(
      fb1.fingerprint,
    );
    expect(firstSignal({ ...fb, id: "owned-42" }).fingerprint).toBe(
      firstSignal({ title: "Changed description", id: "owned-42" }).fingerprint,
    );

    const reqText =
      "Show the remaining-task count above the list, independent of its filter. Update it after adding, completing, reopening or deleting a task.";
    const plain = firstSignal({
      title: "Task feedback",
      context: {
        request: reqText,
        token: "private-token-sentinel",
        user: { email: "private-user-sentinel" },
      },
      request: {
        headers: { authorization: "private-auth-sentinel" },
        body: "private-http-body-sentinel",
      },
    });
    expect(JSON.parse(plain.context).context.request).toBe(reqText);
    expect(plain.context).not.toContain("private-");
    expect(JSON.parse(plain.context).payload).not.toHaveProperty("request");
    expect(
      firstSignal({
        title: "Task feedback",
        context: { request: "Show the completed-task count below the list." },
      }).fingerprint,
    ).not.toBe(plain.fingerprint);

    const bounded = firstSignal({
      title: "Request context",
      request: "x".repeat(3_000),
      context: { Request: "https://source.example/feedback?token=private#private" },
    });
    expect(JSON.parse(bounded.context).payload.request).toBe("x".repeat(2_000));
    expect(JSON.parse(bounded.context).context.Request).toBe("https://source.example/feedback");
    expect(bounded.context).not.toContain("private");
  });
});

describe("monitoring sources, routes, candidate diff, and settings notice", () => {
  test("monitoringSourceAvailable enforces reviewed Project/system grants and connected revision roles", () => {
    const base = {
      id: "source",
      scope: "project" as const,
      projectId: "project",
      ownerId: null,
      editable: true,
      current: {
        id: "reviewed",
        revision: 1,
        digest: "a".repeat(64),
        content: {
          name: "Monitoring",
          description: "",
          endpoint: "https://source.example/mcp",
          provider: "custom" as const,
          authentication: "oauth" as const,
          roles: ["planning" as const, "build" as const],
        },
      },
      connection: {
        id: "source",
        revisionId: "reviewed",
        state: "ready" as const,
        version: 1,
        tools: [],
        allowedTools: ["read_issue"],
        projectGrants: [],
        editable: true,
      },
    } satisfies MCPLibraryView["entries"][number];
    const rev0 = base.current;
    const shared = { ...base, scope: "system" as const, projectId: null };
    const cases: Array<[MCPLibraryView["entries"][number], string, boolean]> = [
      [base, "project", true],
      [base, "another-project", false],
      [{ ...base, scope: "personal" }, "project", false],
      [{ ...base, connection: null }, "project", false],
      ...(["authorizing", "reconnect", "revoked"] as const).map(
        (state): [MCPLibraryView["entries"][number], string, boolean] => [
          { ...base, connection: { ...base.connection, state } },
          "project",
          false,
        ],
      ),
      [{ ...base, connection: { ...base.connection, allowedTools: [] } }, "project", false],
      [shared, "project", false],
      [
        { ...shared, connection: { ...base.connection, projectGrants: ["another-project"] } },
        "project",
        false,
      ],
      [
        { ...shared, connection: { ...base.connection, projectGrants: ["project"] } },
        "project",
        true,
      ],
      [{ ...base, current: { ...rev0, id: "unconnected" } }, "project", false],
      [
        { ...base, current: { ...rev0, content: { ...rev0.content, roles: ["planning"] } } },
        "project",
        false,
      ],
    ];
    for (const [entry, projectId, expected] of cases)
      expect(monitoringSourceAvailable(entry, projectId)).toBe(expected);
  });

  test("routes accept external webhook + hook-secret OTLP, forward pre-auth preview once, and reject browser Origin/settings paths", async () => {
    const id = crypto.randomUUID();
    const key = "a".repeat(43);
    const preview = { projectId: crypto.randomUUID() } as const;
    const received: unknown[][] = [];
    const otelCalls: unknown[][] = [];
    const routes = createMonitoringRoutes({
      authenticate: async (hook: string, secret: string) =>
        hook === id && secret === key ? preview : null,
      receive: async (...args: unknown[]) => {
        received.push(args);
        return { limited: false, accepted: 1, duplicates: 0, ignored: 0 };
      },
      receiveOtel: async (...args: unknown[]) => {
        otelCalls.push(args);
        return { limited: false, servicesObserved: 2, incidentsAccepted: 0 };
      },
    } as unknown as ReturnType<typeof createMonitoringController>);
    expect(routes).not.toHaveProperty("settings");

    const body = JSON.stringify({ title: "Owned external request", id: "owned-request" });
    const postJson = (path: string, payload: string, extra?: Record<string, string>) =>
      routes.intake(
        new Request(`https://kabiro.test${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...extra },
          body: payload,
        }),
      );

    const res = await postJson(`/hooks/inputs/${id}/${key}`, body);
    expect([
      res?.status,
      res?.headers.get("cache-control"),
      res?.headers.get("referrer-policy"),
    ]).toEqual([202, "no-store", "no-referrer"]);
    expect(await postJson(`/hooks/monitoring/${id}/${key}`, body)).toBeUndefined();
    expect(received).toHaveLength(1);
    expect(received[0]?.slice(0, 2)).toEqual([id, key]);
    expect(received[0]?.[3]).toEqual(preview);

    expect(
      (await postJson(`/hooks/inputs/${id}/${key}`, body, { origin: "https://kabiro.test" }))
        ?.status,
    ).toBe(404);
    expect(received).toHaveLength(1);
    expect(
      await routes.intake(new Request(`https://kabiro.test/api/projects/${id}/inputs`)),
    ).toBeUndefined();

    const otelBody = JSON.stringify({ resourceSpans: [] });
    expect((await postJson(`/hooks/inputs/${id}/${key}/v1/traces`, otelBody))?.status).toBe(200);
    expect(otelCalls).toHaveLength(1);
    expect(otelCalls[0]?.[3]).toEqual(preview);
    expect(
      (
        await postJson(`/hooks/inputs/${id}/v1/traces`, otelBody, {
          authorization: "Bearer deploy-otel-token-1234567890abcdef",
        })
      )?.status,
    ).toBe(404);
  });

  test("in-memory webhook rate limiter enforces fixed window, isolates hooks, expires cleanly, and bounds entries", () => {
    let clock = 1_700_000_000_000;
    const limiter = createMonitoringRateLimiter({
      windowMs: MONITORING_RATE_LIMIT_WINDOW_MS,
      maxRequests: MONITORING_RATE_LIMIT_MAX_REQUESTS,
      maxEntries: 3,
      now: () => clock,
    });

    expect(limiter.lastReceivedAt("hook-a")).toBeNull();
    expect(limiter.snapshot("hook-a")).toBeNull();

    for (let i = 0; i < MONITORING_RATE_LIMIT_MAX_REQUESTS; i++) {
      expect(limiter.consume("hook-a")).toBe(true);
    }
    expect(limiter.consume("hook-a")).toBe(false);
    expect(limiter.snapshot("hook-a")).toEqual({
      count: MONITORING_RATE_LIMIT_MAX_REQUESTS,
      current: true,
      lastReceivedAt: new Date(clock).toISOString(),
    });

    // Other hooks remain isolated.
    expect(limiter.consume("hook-b")).toBe(true);
    expect(limiter.snapshot("hook-b")?.count).toBe(1);

    // Advancing past the 1-minute window resets the count on next request.
    clock += MONITORING_RATE_LIMIT_WINDOW_MS;
    expect(limiter.snapshot("hook-a")?.current).toBe(false);
    expect(limiter.snapshot("hook-a")?.count).toBe(0);
    expect(limiter.consume("hook-a")).toBe(true);
    expect(limiter.snapshot("hook-a")).toEqual({
      count: 1,
      current: true,
      lastReceivedAt: new Date(clock).toISOString(),
    });

    // Bounded capacity evicts the oldest entry when exceeding maxEntries.
    expect(limiter.consume("hook-c")).toBe(true);
    expect(limiter.consume("hook-d")).toBe(true);
    expect(limiter.size).toBeLessThanOrEqual(3);

    // Reset clears a single hook or all hooks cleanly.
    limiter.reset("hook-a");
    expect(limiter.snapshot("hook-a")).toBeNull();
    limiter.reset();
    expect(limiter.size).toBe(0);
  });
});
