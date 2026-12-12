import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { monitoringSourceAvailable } from "#domain/monitoring";
import type { MCPAssignment, MCPLibraryView } from "#domain/skills-and-mcp";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { mcpSourceAlias } from "../mcp/sources";
import type { createMonitoringController } from "./controller";
import { diagnoseMonitoringIncident } from "./diagnosis";
import {
  deriveDeployOtelToken,
  mergeObservedOtelTopology,
  parseOtlpTraces,
  redactOtelText,
} from "./otel";
import { monitoringSignals } from "./payload";
import {
  createMonitoringRateLimiter,
  MONITORING_RATE_LIMIT_MAX_REQUESTS,
  MONITORING_RATE_LIMIT_WINDOW_MS,
} from "./rate-limit";
import { createMonitoringRoutes } from "./routes";
import { createMonitoringDraft, monitoringSaveNotice } from "./settings-types";

const otlpAttr = (
  key: string,
  val: string | number,
  kind: "stringValue" | "intValue" | "doubleValue" = "stringValue",
) => ({ key, value: { [kind]: val } });

const resourceSpan = (attrs: ReturnType<typeof otlpAttr>[], spans: Record<string, unknown>[]) => ({
  resource: { attributes: attrs },
  scopeSpans: [{ spans }],
});

const firstSignal = (input: unknown) => fixtureValue(monitoringSignals(input)[0], "firstSignal");

describe("OpenTelemetry OTLP/HTTP JSON intake", () => {
  test("redacts PII/secrets, routes GenAI vs error spans, respects capturePayloads, and derives versioned tokens", () => {
    const cleaned = redactOtelText(
      "User max@example.de with IBAN DE89370400440532013000 sent Bearer eyJhbGciOiJIUzI1NiJ9 and sk-live_1234567890abcdef to https://api.example.com/v1?api_key=secret123",
    );
    for (const secret of [
      "max@example.de",
      "DE89370400440532013000",
      "eyJhbGciOiJIUzI1NiJ9",
      "sk-live_1234567890abcdef",
      "secret123",
    ])
      expect(cleaned).not.toContain(secret);
    for (const marker of [
      "[redacted-email]",
      "[redacted-iban]",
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
            {
              traceId: "aaa111",
              spanId: "s1",
              name: "agent.turn",
              startTimeUnixNano: "1700000000000000000",
              endTimeUnixNano: "1700000001250000000",
              attributes: [
                otlpAttr("gen_ai.agent.name", "support-assistant"),
                otlpAttr("gen_ai.request.model", "gpt-6.1-sol"),
                otlpAttr("gen_ai.prompt.version", "prompt-v4"),
                otlpAttr("gen_ai.usage.input_tokens", "140", "intValue"),
                otlpAttr("gen_ai.usage.output_tokens", "60", "intValue"),
                otlpAttr("feedback.score", 0.9, "doubleValue"),
                otlpAttr("gen_ai.prompt", "Refund request from anna@example.de"),
                otlpAttr("gen_ai.completion", "Refunds are possible within 30 days."),
              ],
            },
            {
              traceId: "aaa111",
              spanId: "s2",
              parentSpanId: "s1",
              name: "lookup-policy",
              startTimeUnixNano: "1700000000100000000",
              endTimeUnixNano: "1700000000320000000",
              attributes: [
                otlpAttr("gen_ai.operation.name", "execute_tool"),
                otlpAttr("gen_ai.tool.name", "lookup-policy"),
              ],
            },
            {
              traceId: "bbb222",
              spanId: "s3",
              name: "GET /api/checkout",
              startTimeUnixNano: "1700000000000000000",
              endTimeUnixNano: "1700000000500000000",
              status: { code: 2, message: "Upstream payment gateway 503" },
              attributes: [otlpAttr("http.route", "/api/checkout")],
            },
          ],
        ),
      ],
    };

    const withPayloads = parseOtlpTraces(payload, { capturePayloads: true });
    expect(withPayloads.signals).toHaveLength(1);
    expect(withPayloads.signals[0]?.title).toContain("Upstream payment gateway 503");
    expect(JSON.parse(withPayloads.signals[0]?.context ?? "{}")).toMatchObject({
      service: "demo-assistant",
      version: "v2.4",
      environment: "production",
    });
    expect(withPayloads.agentTraces).toHaveLength(1);
    expect(withPayloads.agentTraces[0]).toMatchObject({
      traceId: "aaa111",
      entityName: "support-assistant",
      status: "ok",
      modelId: "gpt-6.1-sol",
      durationMs: 1250,
      inputTokens: 140,
      outputTokens: 60,
      environment: "production",
      promptVersion: "prompt-v4",
      feedbackScore: 0.9,
      inputText: "Refund request from [redacted-email]",
      outputText: "Refunds are possible within 30 days.",
    });
    expect(withPayloads.agentTraces[0]?.steps).toHaveLength(1);
    expect(withPayloads.agentTraces[0]?.steps[0]?.kind).toBe("tool");

    const metadataOnly = parseOtlpTraces(payload, { capturePayloads: false });
    expect(metadataOnly.agentTraces[0]?.inputText).not.toContain("Refund request");
    expect(metadataOnly.agentTraces[0]?.outputText).toBe("");

    for (const [status, score, expectedFragment] of [
      [
        { code: 2, message: "Tool timeout contacting ERP" },
        undefined,
        "Tool timeout contacting ERP",
      ],
      [{ code: 1 }, 0.25, "Low feedback score (25%)"],
    ] as const) {
      const reg = parseOtlpTraces(
        {
          resourceSpans: [
            resourceSpan(
              [otlpAttr("deployment.environment.name", "production")],
              [
                {
                  traceId: "reg-trace-1",
                  spanId: "sp-1",
                  name: "agent.run",
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000001000000000",
                  status,
                  attributes: [
                    otlpAttr("gen_ai.agent.name", "billing-agent"),
                    otlpAttr("gen_ai.prompt.version", "v5"),
                    ...(score !== undefined
                      ? [otlpAttr("feedback.score", score, "doubleValue")]
                      : []),
                  ],
                },
              ],
            ),
          ],
        },
        { capturePayloads: false },
      );
      expect(reg.agentTraces).toHaveLength(1);
      expect(reg.signals).toHaveLength(1);
      expect(reg.signals[0]?.title).toContain("Agent regression: billing-agent (v5)");
      expect(reg.signals[0]?.title).toContain(expectedFragment);
    }

    const topo = parseOtlpTraces(
      {
        resourceSpans: [
          resourceSpan(
            [
              otlpAttr("service.name", "web-api"),
              otlpAttr("service.version", "1.4.2"),
              otlpAttr("deployment.environment.name", "production"),
            ],
            [
              {
                traceId: "live-1",
                spanId: "sp-web",
                name: "GET /orders",
                startTimeUnixNano: "1700000000000000000",
                endTimeUnixNano: "1700000000045000000",
                status: { code: 1 },
                attributes: [otlpAttr("http.route", "/orders")],
              },
              {
                traceId: "live-1",
                spanId: "sp-db",
                parentSpanId: "sp-web",
                name: "SELECT orders",
                startTimeUnixNano: "1700000000005000000",
                endTimeUnixNano: "1700000000012000000",
                status: { code: 1 },
                attributes: [otlpAttr("db.system", "postgresql")],
              },
            ],
          ),
          resourceSpan(
            [
              otlpAttr("service.name", "billing-worker"),
              otlpAttr("service.version", "1.4.2"),
              otlpAttr("deployment.environment.name", "production"),
            ],
            [
              {
                traceId: "live-1",
                spanId: "sp-worker",
                parentSpanId: "sp-web",
                name: "charge.invoice",
                startTimeUnixNano: "1700000000015000000",
                endTimeUnixNano: "1700000000035000000",
                status: { code: 1 },
                attributes: [otlpAttr("messaging.system", "redis")],
              },
            ],
          ),
        ],
      },
      { capturePayloads: false },
    );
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

    expect(
      deriveDeployOtelToken({ signingKey: "sec", projectId: "p1", hookId: "h1", hookVersion: 1 }),
    ).not.toBe(
      deriveDeployOtelToken({ signingKey: "sec", projectId: "p1", hookId: "h1", hookVersion: 2 }),
    );
  });
});

describe("monitoringSignals payload parsing and redaction", () => {
  test("coalesces Sentry/Prometheus/Azure/SNS/generic alerts and redacts/bounds payloads", () => {
    const sentry = {
      action: "created",
      data: {
        issue: {
          id: "42",
          title: "Null item",
          web_url: "https://errors.example/issues/42?token=private",
        },
        event: {
          event_id: "one",
          exception: { values: [{ type: "TypeError", value: "item is null" }] },
          request: { headers: { authorization: "secret" } },
          user: { email: "private@example.test" },
        },
      },
    };
    const s1 = firstSignal(sentry);
    const s2 = firstSignal({
      ...sentry,
      data: { ...sentry.data, event: { ...sentry.data.event, event_id: "two", timestamp: 200 } },
    });
    expect(s1.fingerprint).toBe(s2.fingerprint);
    expect(s1.reference).toBe("https://errors.example/issues/42");
    expect(s1.context).toContain("TypeError");
    expect(s1.context).not.toContain("private");
    expect(s1.context).not.toContain("secret");
    expect(
      firstSignal({
        ...sentry,
        data: { ...sentry.data, issue: { ...sentry.data.issue, id: "43" } },
      }).fingerprint,
    ).not.toBe(s1.fingerprint);

    const grouped = monitoringSignals({
      status: "firing",
      alerts: [
        {
          fingerprint: "a",
          labels: { alertname: "Bad response", pod: "app-a" },
          annotations: { summary: "Application error" },
        },
        {
          fingerprint: "b",
          labels: { alertname: "Bad response", pod: "app-b" },
          status: "resolved",
        },
      ],
    });
    expect(grouped).toHaveLength(2);
    expect(grouped[0]?.title).toBe("Application error");
    expect(grouped[1]?.ignored).toBe(true);
    expect(grouped[0]?.fingerprint).not.toBe(grouped[1]?.fingerprint);
    expect(() => monitoringSignals({ alerts: Array.from({ length: 21 }, () => ({})) })).toThrow(
      "20",
    );

    const azure = (id: string, target: string) => ({
      data: {
        essentials: {
          alertId: id,
          alertRule: "Application exceptions",
          monitoringService: "Application Insights",
          alertTargetIDs: [target],
          monitorCondition: "Fired",
          firedDateTime: id,
        },
      },
    });
    expect(firstSignal(azure("first", "resource")).fingerprint).toBe(
      firstSignal(azure("second", "resource")).fingerprint,
    );
    expect(firstSignal(azure("first", "resource")).fingerprint).not.toBe(
      firstSignal(azure("first", "other")).fingerprint,
    );

    const generic = firstSignal({
      title: "Invalid invoice",
      context: { token: "secret", user: { name: "Private person" }, stack: "x".repeat(100_000) },
      callback: "https://internal.invalid",
      projectId: "must-not-route",
      NewStateValue: "ALARM",
    });
    expect(generic.context.length).toBeLessThanOrEqual(16_000);
    for (const leaked of ["secret", "Private person", "must-not-route", "internal"])
      expect(generic.context).not.toContain(leaked);
    expect(
      monitoringSignals({ Type: "SubscriptionConfirmation", SubscribeURL: "https://internal" }),
    ).toEqual([]);
    expect(
      firstSignal({
        Type: "Notification",
        Message: JSON.stringify({
          AlarmName: "Application alarm",
          AlarmArn: "owned-alarm",
          NewStateValue: "OK",
        }),
      }).ignored,
    ).toBe(true);
    expect(() => monitoringSignals([])).toThrow("JSON object");
    expect(() => monitoringSignals({ Type: "Notification", Message: "not JSON" })).toThrow(
      "JSON alert",
    );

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

describe("monitoring diagnosis", () => {
  test.each(["grounded", "ungrounded", "missing", "exhausted"] as const)(
    "gates native tools and rejects ungrounded fixes: %s",
    async (scenario) => {
      const grounded = scenario === "grounded";
      const missing = scenario === "missing";
      const exhausted = scenario === "exhausted";
      const noFix = missing || exhausted;
      const connectionId = crypto.randomUUID();
      const commit = "a".repeat(40);
      const source = mcpSourceAlias(connectionId, "read_issue");
      const assignment: MCPAssignment = {
        connectionId,
        credentialEpoch: crypto.randomUUID(),
        revisionId: crypto.randomUUID(),
        policyVersion: 1,
        required: true,
        tools: [
          {
            name: "read_issue",
            description: "Read an issue",
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
            digest: "b".repeat(64),
            readOnlyHint: true,
          },
        ],
      };
      let requests = 0;
      let sourceReads = 0;
      let usageBegins = 0;
      let usageSettles = 0;
      const observations: unknown[] = [];
      const provider = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const body = await request.json();
          const offered = body.tools ?? [];
          const discovery = offered.find(
            (t: { function: { name: string } }) => t.function.name === "find_application_code",
          );
          if (discovery) {
            expect(discovery.function.description).toContain("filename search, not semantic");
            expect(discovery.function.parameters.properties.query.description).toContain(
              "Literal file path or filename fragment only",
            );
          }
          const names = offered.map((t: { function: { name: string } }) => t.function.name);
          if (requests === 0) {
            expect(names).toEqual([source]);
            expect(body.tool_choice).toBe("required");
          } else if ((missing && requests >= 3) || (exhausted && requests >= 5)) {
            expect(names).toEqual([]);
            expect(body.tools).toBeUndefined();
          } else if (requests === 1 || noFix) {
            expect(names).toContain("find_application_code");
            expect(names).not.toContain("read_application_code");
          } else {
            expect(names).toContain("read_application_code");
          }
          requests++;
          expect(JSON.stringify(body.messages)).not.toContain("provider-reusable-token");
          const next =
            exhausted && requests <= 5
              ? { name: source, args: { id: "42" } }
              : grounded || missing
                ? [
                    { name: source, args: { id: "42" } },
                    { name: "find_application_code", args: { query: "invoice" } },
                    missing
                      ? { name: "find_application_code", args: { query: "" } }
                      : {
                          name: "read_application_code",
                          args: {
                            commitSha: commit,
                            path: "src/invoice.ts",
                            startLine: 1,
                            lineCount: 80,
                          },
                        },
                  ][requests - 1]
                : undefined;
          return Response.json({
            id: `owned-diagnosis-${requests}`,
            object: "chat.completion",
            created: 1,
            model: "owned-monitoring",
            choices: [
              {
                index: 0,
                finish_reason: next ? "tool_calls" : "stop",
                message: next
                  ? {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: `owned-call-${requests}`,
                          type: "function",
                          function: { name: next.name, arguments: JSON.stringify(next.args) },
                        },
                      ],
                    }
                  : {
                      role: "assistant",
                      content: JSON.stringify({
                        diagnosis: {
                          outcome: noFix ? "insufficient-context" : "fix",
                          title: "Handle an absent invoice",
                          explanation:
                            "The monitored stack and inspected code dereference an absent invoice.",
                          requirements: noFix
                            ? null
                            : {
                                summary:
                                  "Return the existing not-found result for an absent invoice.",
                                acceptanceCriteria: [
                                  "Absent invoices return not found without throwing.",
                                  "Existing invoices keep their current result.",
                                ],
                                nonGoals: [],
                              },
                          code: noFix ? [] : [{ commitSha: commit, path: "src/invoice.ts" }],
                        },
                      }),
                    },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          });
        },
      });
      try {
        const result = diagnoseMonitoringIncident({
          title: "Invoice error",
          reference: "https://source.example/issues/42",
          context: "invoice is null",
          projectId: crypto.randomUUID(),
          userId: crypto.randomUUID(),
          modelId: "owned-monitoring",
          assignment,
          connection: {
            baseURL: `http://127.0.0.1:${provider.port}/v1`,
            apiKey: "owned-model-fixture",
          },
          mcp: {
            call: async (selected, _project, _user, name, args) => {
              expect(selected).toEqual(assignment);
              expect(name).toBe("read_issue");
              expect(args).toEqual({ id: "42" });
              sourceReads++;
              return {
                content: "Owned issue 42: invoice is null at src/invoice.ts:1",
                isError: false,
              };
            },
          },
          code: {
            codePaths: async () => ({
              commitSha: commit,
              paths: missing ? [] : ["src/invoice.ts", "scripts/deploy.ts"],
              truncated: false,
            }),
            code: async (_project, value) => ({
              ...(value as {
                commitSha: string;
                path: string;
                startLine: number;
                lineCount: number;
              }),
              body: "1: return invoice.id;",
              truncated: false,
              url: `https://forge.example/src/${commit}/src/invoice.ts`,
            }),
          },
          signal: AbortSignal.timeout(5_000),
          authorize: async () => {},
          usage: {
            begin: async () => void usageBegins++,
            record: async () => {},
            settle: async () => void usageSettles++,
          },
          observe: async (value) => void observations.push(value),
        });
        if (grounded) {
          expect((await result).requirements?.nonGoals).toContain(
            "Do not weaken, skip or remove checks or regression coverage.",
          );
          expect({ requests, sourceReads, obs: observations.length }).toEqual({
            requests: 4,
            sourceReads: 1,
            obs: 2,
          });
        } else if (noFix) {
          expect((await result).outcome).toBe("insufficient-context");
          expect({ requests, sourceReads, obs: observations.length }).toEqual({
            requests: exhausted ? 6 : 4,
            sourceReads: exhausted ? 5 : 1,
            obs: exhausted ? 5 : 1,
          });
        } else {
          await expect(result).rejects.toThrow("did not establish");
          expect({ requests, sourceReads }).toEqual({ requests: 1, sourceReads: 0 });
        }
        expect({ usageBegins, usageSettles }).toEqual({ usageBegins: 1, usageSettles: 1 });
      } finally {
        await provider.stop(true);
      }
    },
  );
});

describe("monitoring sources, routes, candidate diff, and settings notice", () => {
  test("monitoringSourceAvailable enforces reviewed Project/system grants and connected revision roles", () => {
    const base = {
      id: "source",
      scope: "project" as const,
      projectId: "project",
      ownerId: null,
      editable: true,
      revisions: [
        {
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
      ],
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
    const rev0 = fixtureValue(base.revisions[0], "rev0");
    const planningOnly = { ...rev0, content: { ...rev0.content, roles: ["planning" as const] } };
    const shared = { ...base, scope: "system" as const, projectId: null };

    expect(monitoringSourceAvailable(base, "project")).toBe(true);
    expect(monitoringSourceAvailable(base, "another-project")).toBe(false);
    expect(monitoringSourceAvailable({ ...base, scope: "personal" }, "project")).toBe(false);
    expect(monitoringSourceAvailable({ ...base, connection: null }, "project")).toBe(false);
    for (const state of ["disconnected", "authorizing", "review", "reconnect", "revoked"] as const)
      expect(
        monitoringSourceAvailable(
          { ...base, connection: { ...base.connection, state } },
          "project",
        ),
      ).toBe(false);
    expect(
      monitoringSourceAvailable(
        { ...base, connection: { ...base.connection, allowedTools: [] } },
        "project",
      ),
    ).toBe(false);
    expect(monitoringSourceAvailable(shared, "project")).toBe(false);
    expect(
      monitoringSourceAvailable(
        { ...shared, connection: { ...base.connection, projectGrants: ["another-project"] } },
        "project",
      ),
    ).toBe(false);
    expect(
      monitoringSourceAvailable(
        { ...shared, connection: { ...base.connection, projectGrants: ["project"] } },
        "project",
      ),
    ).toBe(true);
    expect(
      monitoringSourceAvailable(
        { ...base, revisions: [{ ...rev0, id: "unconnected" }] },
        "project",
      ),
    ).toBe(false);
    expect(monitoringSourceAvailable({ ...base, revisions: [planningOnly] }, "project")).toBe(
      false,
    );
    expect(
      monitoringSourceAvailable(
        { ...base, revisions: [{ ...planningOnly, id: "newer", revision: 2 }, ...base.revisions] },
        "project",
      ),
    ).toBe(true);
  });

  test("routes accept external webhook + deploy Bearer OTLP, reject browser Origin and settings paths", async () => {
    const id = crypto.randomUUID();
    const key = "a".repeat(43);
    const received: unknown[][] = [];
    const routes = createMonitoringRoutes({
      authenticate: async (hook: string, secret: string) => hook === id && secret === key,
      receive: async (...args: unknown[]) => {
        received.push(args);
        return { limited: false, accepted: 1, duplicates: 0, ignored: 0 };
      },
    } as unknown as ReturnType<typeof createMonitoringController>);
    expect(routes).not.toHaveProperty("settings");
    const body = JSON.stringify({ title: "Owned external request", id: "owned-request" });
    for (const kind of ["inputs", "monitoring"]) {
      const res = await routes.intake(
        new Request(`https://kabiro.test/hooks/${kind}/${id}/${key}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      );
      expect(res?.status).toBe(202);
      expect(res?.headers.get("cache-control")).toBe("no-store");
      expect(res?.headers.get("referrer-policy")).toBe("no-referrer");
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

    const bearer = "deploy-otel-token-1234567890abcdef";
    const otelCalls: unknown[][] = [];
    const otelRoutes = createMonitoringRoutes({
      authenticate: async () => false,
      authenticateDeployOtel: async (hook: string, token: string) =>
        hook === id && token === bearer,
      receiveOtel: async (...args: unknown[]) => {
        otelCalls.push(args);
        return { limited: false, tracesAccepted: 2, incidentsAccepted: 0 };
      },
    } as unknown as ReturnType<typeof createMonitoringController>);
    expect(
      (
        await otelRoutes.intake(
          new Request(`https://kabiro.test/hooks/monitoring/${id}/v1/traces`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
            body: JSON.stringify({ resourceSpans: [] }),
          }),
        )
      )?.status,
    ).toBe(200);
    expect(otelCalls).toHaveLength(1);
    expect(otelCalls[0]?.[4]).toBe("deploy-bearer");
    expect(
      (
        await otelRoutes.intake(
          new Request(`https://kabiro.test/hooks/monitoring/${id}/v1/traces`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer wrong-token-1234567890abcdef",
            },
            body: JSON.stringify({ resourceSpans: [] }),
          }),
        )
      )?.status,
    ).toBe(404);
  });

  test("monitoringSaveNotice formats disclaimers and createMonitoringDraft initializes defaults", () => {
    expect(monitoringSaveNotice(0, false)).toBe("Input enabled for new requests.");
    expect(monitoringSaveNotice(2, false)).toBe(
      "Input enabled for new requests. Earlier work is not resumed.",
    );
    expect(monitoringSaveNotice(2, true)).toBe("Input enabled for new requests.");
    const draft = createMonitoringDraft({ id: "proj-1", name: "Demo" }, undefined, "conn-1");
    expect(draft.input.connectionIds).toEqual(["conn-1"]);
    expect(draft.input.delegation).toBe("prepare-ticket");
    expect(draft.input.enabled).toBe(true);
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
