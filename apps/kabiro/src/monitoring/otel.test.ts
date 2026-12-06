import { describe, expect, test } from "bun:test";
import {
  deriveDeployOtelToken,
  mergeObservedOtelTopology,
  parseOtlpTraces,
  redactOtelText,
} from "./otel";

describe("OpenTelemetry OTLP/HTTP JSON intake", () => {
  test("redactOtelText strips emails, IBANs, tokens, and query secrets", () => {
    const cleaned = redactOtelText(
      "User max@example.de with IBAN DE89370400440532013000 sent Bearer eyJhbGciOiJIUzI1NiJ9 and sk-live_1234567890abcdef to https://api.example.com/v1?api_key=secret123",
    );
    expect(cleaned).not.toContain("max@example.de");
    expect(cleaned).not.toContain("DE89370400440532013000");
    expect(cleaned).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(cleaned).not.toContain("sk-live_1234567890abcdef");
    expect(cleaned).not.toContain("secret123");
    expect(cleaned).toContain("[redacted-email]");
    expect(cleaned).toContain("[redacted-iban]");
    expect(cleaned).toContain("Bearer [redacted-token]");
    expect(cleaned).toContain("[redacted-key]");
    expect(cleaned).toContain("?[redacted-query]");
  });

  test("routes GenAI spans to agentTraces and non-GenAI error spans to monitoring signals", () => {
    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "adac-assistant" } },
              { key: "service.version", value: { stringValue: "v2.4" } },
              { key: "deployment.environment.name", value: { stringValue: "production" } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "aaa111",
                  spanId: "s1",
                  name: "agent.turn",
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000001250000000",
                  attributes: [
                    { key: "gen_ai.agent.name", value: { stringValue: "support-assistant" } },
                    { key: "gen_ai.request.model", value: { stringValue: "gpt-6.1-sol" } },
                    { key: "gen_ai.prompt.version", value: { stringValue: "prompt-v4" } },
                    { key: "gen_ai.usage.input_tokens", value: { intValue: "140" } },
                    { key: "gen_ai.usage.output_tokens", value: { intValue: "60" } },
                    { key: "feedback.score", value: { doubleValue: 0.9 } },
                    {
                      key: "gen_ai.prompt",
                      value: { stringValue: "Refund request from anna@example.de" },
                    },
                    {
                      key: "gen_ai.completion",
                      value: { stringValue: "Refunds are possible within 30 days." },
                    },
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
                    { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
                    { key: "gen_ai.tool.name", value: { stringValue: "lookup-policy" } },
                  ],
                },
                {
                  traceId: "bbb222",
                  spanId: "s3",
                  name: "GET /api/checkout",
                  startTimeUnixNano: "1700000000000000000",
                  endTimeUnixNano: "1700000000500000000",
                  status: { code: 2, message: "Upstream payment gateway 503" },
                  attributes: [{ key: "http.route", value: { stringValue: "/api/checkout" } }],
                },
              ],
            },
          ],
        },
      ],
    };

    const withPayloads = parseOtlpTraces(payload, { capturePayloads: true });
    expect(withPayloads.signals).toHaveLength(1);
    expect(withPayloads.signals[0]?.title).toContain("Upstream payment gateway 503");
    expect(JSON.parse(withPayloads.signals[0]?.context ?? "{}")).toMatchObject({
      service: "adac-assistant",
      version: "v2.4",
      environment: "production",
    });

    expect(withPayloads.agentTraces).toHaveLength(1);
    const trace = withPayloads.agentTraces[0];
    expect(trace).toMatchObject({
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
    });
    expect(trace?.inputText).toBe("Refund request from [redacted-email]");
    expect(trace?.outputText).toBe("Refunds are possible within 30 days.");
    expect(trace?.steps).toHaveLength(1);
    expect(trace?.steps[0]?.kind).toBe("tool");

    // When payload capture is disabled, no prompt or response text is persisted
    const metadataOnly = parseOtlpTraces(payload, { capturePayloads: false });
    expect(metadataOnly.agentTraces[0]?.inputText).not.toContain("Refund request");
    expect(metadataOnly.agentTraces[0]?.outputText).toBe("");
  });

  test.each([
    [
      "agent execution error",
      {
        status: { code: 2, message: "Tool timeout contacting ERP" },
        score: undefined,
        expectedFragment: "Tool timeout contacting ERP",
      },
    ],
    [
      "low feedback score (< 0.5)",
      {
        status: { code: 1 },
        score: 0.25,
        expectedFragment: "Low feedback score (25%)",
      },
    ],
  ] as const)(
    "routes failing production GenAI traces into monitoring regression signals: %s",
    (_label, scenario) => {
      const parsed = parseOtlpTraces(
        {
          resourceSpans: [
            {
              resource: {
                attributes: [
                  { key: "deployment.environment.name", value: { stringValue: "production" } },
                ],
              },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: "reg-trace-1",
                      spanId: "sp-1",
                      name: "agent.run",
                      startTimeUnixNano: "1700000000000000000",
                      endTimeUnixNano: "1700000001000000000",
                      status: scenario.status,
                      attributes: [
                        { key: "gen_ai.agent.name", value: { stringValue: "billing-agent" } },
                        { key: "gen_ai.prompt.version", value: { stringValue: "v5" } },
                        ...(scenario.score !== undefined
                          ? [{ key: "feedback.score", value: { doubleValue: scenario.score } }]
                          : []),
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        { capturePayloads: false },
      );

      expect(parsed.agentTraces).toHaveLength(1);
      expect(parsed.signals).toHaveLength(1);
      expect(parsed.signals[0]?.title).toContain("Agent regression: billing-agent (v5)");
      expect(parsed.signals[0]?.title).toContain(scenario.expectedFragment);
    },
  );

  test("extracts live healthy service telemetry, cross-service edges, and DB/messaging dependencies from standard OTLP spans", () => {
    const parsed = parseOtlpTraces(
      {
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "web-api" } },
                { key: "service.version", value: { stringValue: "1.4.2" } },
                { key: "deployment.environment.name", value: { stringValue: "production" } },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: "live-1",
                    spanId: "sp-web",
                    name: "GET /orders",
                    startTimeUnixNano: "1700000000000000000",
                    endTimeUnixNano: "1700000000045000000",
                    status: { code: 1 },
                    attributes: [{ key: "http.route", value: { stringValue: "/orders" } }],
                  },
                  {
                    traceId: "live-1",
                    spanId: "sp-db",
                    parentSpanId: "sp-web",
                    name: "SELECT orders",
                    startTimeUnixNano: "1700000000005000000",
                    endTimeUnixNano: "1700000000012000000",
                    status: { code: 1 },
                    attributes: [{ key: "db.system", value: { stringValue: "postgresql" } }],
                  },
                ],
              },
            ],
          },
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "billing-worker" } },
                { key: "service.version", value: { stringValue: "1.4.2" } },
                { key: "deployment.environment.name", value: { stringValue: "production" } },
              ],
            },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: "live-1",
                    spanId: "sp-worker",
                    parentSpanId: "sp-web",
                    name: "charge.invoice",
                    startTimeUnixNano: "1700000000015000000",
                    endTimeUnixNano: "1700000000035000000",
                    status: { code: 1 },
                    attributes: [{ key: "messaging.system", value: { stringValue: "redis" } }],
                  },
                ],
              },
            ],
          },
        ],
      },
      { capturePayloads: false },
    );

    expect(parsed.signals).toHaveLength(0);
    expect(parsed.serviceTelemetry.services).toHaveLength(2);
    expect(parsed.serviceTelemetry.services).toContainEqual(
      expect.objectContaining({
        name: "web-api",
        version: "1.4.2",
        environment: "production",
        runs: 1,
        errors: 0,
        avgDurationMs: 45,
      }),
    );
    expect(parsed.serviceTelemetry.edges).toContainEqual(
      expect.objectContaining({
        fromService: "web-api",
        toTarget: "postgres",
        targetKind: "datastore",
        kind: "uses",
      }),
    );
    expect(parsed.serviceTelemetry.edges).toContainEqual(
      expect.objectContaining({
        fromService: "web-api",
        toTarget: "billing-worker",
        targetKind: "service",
        kind: "calls",
      }),
    );
    expect(parsed.serviceTelemetry.edges).toContainEqual(
      expect.objectContaining({
        fromService: "billing-worker",
        toTarget: "redis",
        targetKind: "datastore",
        kind: "uses",
      }),
    );

    const merged = mergeObservedOtelTopology(parsed.serviceTelemetry, parsed.serviceTelemetry);
    const webMerged = merged.services.find((s) => s.name === "web-api");
    expect(webMerged?.runs).toBe(2);

    const t1 = deriveDeployOtelToken({
      signingKey: "sec",
      projectId: "p1",
      hookId: "h1",
      hookVersion: 1,
    });
    const t2 = deriveDeployOtelToken({
      signingKey: "sec",
      projectId: "p1",
      hookId: "h1",
      hookVersion: 2,
    });
    expect(t1).not.toBe(t2);
  });
});
