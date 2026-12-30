type Attr = {
  key: string;
  value:
    | { stringValue: string }
    | { intValue: string }
    | { doubleValue: number }
    | { boolValue: boolean };
};

const toAttrs = (rec: Record<string, string | number | boolean | undefined>) =>
  Object.entries(rec).flatMap(([key, v]): Attr[] =>
    typeof v === "string"
      ? [{ key, value: { stringValue: v } }]
      : typeof v === "boolean"
        ? [{ key, value: { boolValue: v } }]
        : typeof v === "number" && Number.isFinite(v)
          ? [{ key, value: Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v } }]
          : [],
  );

const hex = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("hex");

export function exportOtelSpan(input: {
  name: string;
  startMs: number;
  endMs: number;
  errorMessage?: string | undefined;
  attributes?: Record<string, string | number | boolean | undefined> | undefined;
}) {
  const base = process.env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.trim().replace(/\/+$/, "");
  if (!base) return;
  const endpoint = base.endsWith("/v1/traces") ? base : `${base}/v1/traces`;
  const resource = toAttrs({
    "service.name": process.env["OTEL_SERVICE_NAME"]?.trim() || "kabiro-app",
    "service.version": process.env["APP_VERSION"]?.trim() || "0.1.0",
    "deployment.environment.name": process.env["NODE_ENV"]?.trim() || "development",
  });
  const span = {
    traceId: hex(16),
    spanId: hex(8),
    name: input.name,
    startTimeUnixNano: String(BigInt(Math.round(input.startMs)) * 1_000_000n),
    endTimeUnixNano: String(BigInt(Math.round(input.endMs)) * 1_000_000n),
    status: input.errorMessage ? { code: 2, message: input.errorMessage } : { code: 1 },
    attributes: toAttrs(input.attributes ?? {}),
  };
  const body = JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: resource },
        scopeSpans: [{ scope: { name: "kabiro-starter-otel" }, spans: [span] }],
      },
    ],
  });
  void fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(3_000),
    redirect: "error",
  })
    .then((r) => r.body?.cancel())
    .catch(() => undefined);
}
