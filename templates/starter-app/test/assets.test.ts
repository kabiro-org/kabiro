import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { mock, test } from "node:test";
import { exportOtelSpan } from "../src/otel.ts";
import { startApplication } from "./application.ts";

test("OTLP preserves nanosecond timestamps and cancels bodies without following redirects", async () => {
  const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://collector.example.test";
  let cancelled = 0;
  const requests: RequestInit[] = [];
  const mocked = mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    requests.push(options);
    return new Response(
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      }),
    );
  });
  try {
    exportOtelSpan({ name: "test", startMs: 1_798_627_200_123, endMs: 1_798_627_200_124 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const request = requests[0];
    assert.ok(request);
    assert.equal(request.redirect, "error");
    assert.ok(request.signal instanceof AbortSignal);
    const span = JSON.parse(String(request.body)).resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(span.startTimeUnixNano, "1798627200123000000");
    assert.equal(span.endTimeUnixNano, "1798627200124000000");
    assert.equal(cancelled, 1);
  } finally {
    mocked.mock.restore();
    if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
  }
});

test("Start streams scoped HTML and Nitro serves only public production assets", async () => {
  const app = await startApplication();
  const prefix = "/runtime/01994a7d-0000-7000-8000-000000000001/preview/app";
  const headers = {
    "x-forwarded-host": "01994a7d000070008000000000000001-app.runtime.localhost:58000",
    "x-forwarded-proto": "http",
    "x-forwarded-prefix": prefix,
  };
  try {
    const page = await fetch(app.base, { headers });
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store, no-transform");
    assert.equal(page.headers.get("x-accel-buffering"), "no");
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal(page.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.notEqual(page.headers.get("x-frame-options"), "DENY");
    assert.ok(html.includes(`<base href="${prefix}/">`));
    assert.ok(html.includes("Team Hub"));
    assert.ok(!html.includes("@vite/client"));
    const script = html.match(new RegExp(`src="${prefix}/(assets/[^"]+\\.js)"`))?.[1];
    assert.ok(script, "Start must emit a scoped browser entry");
    const asset = await fetch(`${app.base}/${script}`, { headers });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
    const dir = new URL("../.output/public/assets/", import.meta.url);
    const jsFiles = (await readdir(dir)).filter((n) => n.endsWith(".js"));
    const source = (await Promise.all(jsFiles.map((n) => readFile(new URL(n, dir), "utf8")))).join(
      "\n",
    );
    for (const secret of [
      "Set a strong BETTER_AUTH_SECRET in environment settings",
      "Set DATABASE_URL in your environment settings",
      process.env.BETTER_AUTH_SECRET,
    ])
      if (secret) assert.ok(!source.includes(secret), "Server-only code reached the browser");
    assert.equal(await (await fetch(app.base, { method: "HEAD" })).text(), "");
    for (const p of [
      "/src/auth.ts",
      "/.output/server/index.mjs",
      "/assets/%2e%2e/package.json",
      "/assets/not-found.js",
    ])
      assert.equal((await fetch(app.base + p, { headers })).status, 404);
  } finally {
    await app.close();
  }
});
