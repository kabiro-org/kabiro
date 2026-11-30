import { expect, test } from "bun:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { scopeRuntimeEmbedding } from "./embedding";

test("the Starter can be framed by Factory while retaining its other security directives", async () => {
  const response = scopeRuntimeEmbedding(
    new Response("starter", {
      headers: {
        "content-security-policy":
          "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'self'",
        "x-content-type-options": "nosniff",
      },
    }),
    "http://127.0.0.1:3000",
  );
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'self' http://127.0.0.1:3000",
  );
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await response.text()).toBe("starter");
});

test("the selection bridge uses a fixed protected runtime script without weakening App script CSP", async () => {
  const path = `/runtime/${crypto.randomUUID()}/app/__factory/review-bridge.js`;
  const response = scopeRuntimeEmbedding(
    new Response("<html><body><button>Keep App behavior</button></body></html>", {
      headers: {
        "content-type": "text/html",
        "content-security-policy": "default-src 'none'; script-src 'nonce-app'",
        "content-length": "20",
      },
    }),
    "https://kabiro.example",
    path,
  );
  expect(response.headers.get("content-security-policy")).toContain("script-src 'nonce-app'");
  expect(response.headers.get("content-security-policy")).not.toContain("unsafe-inline");
  expect(response.headers.get("content-length")).toBeNull();
  expect(await response.text()).toEndWith(`</body></html><script src="${path}"></script>`);
  expect(() =>
    scopeRuntimeEmbedding(
      new Response("<body>", { headers: { "content-type": "text/html" } }),
      "https://kabiro.example",
      "/arbitrary/script.js",
    ),
  ).toThrow();
});

test.each(["gzip", "br"])(
  "compressed %s HTML with an implicit body retains working App content and the bridge",
  async (encoding) => {
    const html = "<!doctype html><title>Implicit body</title><button>Working App</button>";
    const content = encoding === "gzip" ? gzipSync(html) : brotliCompressSync(html);
    const path = `/runtime/${crypto.randomUUID()}/app/__factory/review-bridge.js`;
    const response = scopeRuntimeEmbedding(
      new Response(content, {
        headers: { "content-type": "text/html", "content-encoding": encoding },
      }),
      "https://kabiro.example",
      path,
    );
    expect(response.headers.get("content-encoding")).toBeNull();
    const result = await response.text();
    expect(result).toContain("<button>Working App</button>");
    expect(result).toContain(`<script src="${path}"></script>`);
  },
);

test("only the configured shell and the App itself may frame a runtime response", () => {
  const response = scopeRuntimeEmbedding(
    new Response(null, {
      status: 304,
      headers: { "x-frame-options": "DENY", etag: "original" },
    }),
    "https://kabiro.example",
  );
  expect(response.status).toBe(304);
  expect(response.headers.get("etag")).toBe("original");
  expect(response.headers.get("x-frame-options")).toBeNull();
  expect(response.headers.get("content-security-policy")).toBe(
    "frame-ancestors 'self' https://kabiro.example",
  );
  expect(() => scopeRuntimeEmbedding(new Response(), "https://kabiro.example/other")).toThrow();
  expect(() => scopeRuntimeEmbedding(new Response(), "file:///tmp/factory")).toThrow();
});

test("coalesced policies keep their independent script restrictions", () => {
  const response = scopeRuntimeEmbedding(
    new Response(null, {
      headers: {
        "content-security-policy":
          "default-src 'none'; frame-ancestors 'none', script-src 'nonce-test'; FRAME-ANCESTORS https://other.example",
      },
    }),
    "https://kabiro.example",
  );
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'none'; frame-ancestors 'self' https://kabiro.example, script-src 'nonce-test'; frame-ancestors 'self' https://kabiro.example",
  );
});

test("a report-only frame-ancestors policy no longer reports Factory's own embedding", () => {
  const response = scopeRuntimeEmbedding(
    new Response("app", {
      headers: {
        "content-security-policy-report-only":
          "default-src 'self'; frame-ancestors 'self' http://localhost:3002; report-uri /csp",
      },
    }),
    "http://127.0.0.1:3000",
  );
  expect(response.headers.get("content-security-policy-report-only")).toBe(
    "default-src 'self'; frame-ancestors 'self' http://127.0.0.1:3000; report-uri /csp",
  );
  // A report-only policy without that directive is left exactly as the App sent it.
  expect(
    scopeRuntimeEmbedding(
      new Response("app", {
        headers: { "content-security-policy-report-only": "default-src 'self'" },
      }),
      "http://127.0.0.1:3000",
    ).headers.get("content-security-policy-report-only"),
  ).toBe("default-src 'self'");
});
