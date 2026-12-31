import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { withEnvSync, withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { apiUpload, protocolRequest } from "../../shared/api-client";
import { createManagedEventStream } from "../../shared/event-stream";
import {
  CommandError,
  type CommandErrorReason,
  genericFailure,
  plainErrorFor,
  plainErrorMessage,
  plainFailureMessage,
  unreachableMessage,
} from "../../shared/command-error";
import {
  appRuntimeOrigin,
  isolatedRuntimeOrigin,
  runtimeAppOriginRoute,
} from "../../shared/runtime-origins";
import { kabiroBuildDirectory } from "./build-directory";
import { logFailure, reportFailure } from "./failure-log";
import {
  acceptsGzip,
  compressedJson,
  compressResponse,
  kabiroRequestURL,
  readBoundedJSON,
  readBoundedRequestBody,
  requireKabiroOrigin,
} from "./http";
import { createStaticAssets } from "./static-assets";

const ID = "01994a7d-0000-7000-8000-000000000001";
const ORIGIN = "https://kabiro.example.com";

describe("command-error & failure-log", () => {
  const reload = "This request no longer matches what was saved. Reload and try again.";
  const dbMsg =
    "Kabiro could not confirm its saved state. Check the current status before starting another action.";

  test.each([
    ["request failed with 500", genericFailure],
    ["TypeError: x is undefined", genericFailure],
    ["Request failed with 502", genericFailure],
    ["Release command identity was already used", reload],
    ["This save command belongs to another document", reload],
    ["This Runtime Attempt is not connected.", "This workspace is not connected."],
    ["Name is already used in this Project.", "Name is already used in this Project."],
    ['Failed query: select "secret" from "t"\nparams: p', dbMsg],
  ] as const)("plainErrorMessage: %s", (raw, exp) => expect(plainErrorMessage(raw)).toBe(exp));

  test("CommandError codes, reasons, reachability, and plainErrorFor", () => {
    for (const [code, status] of [
      ["invalid", 400],
      ["conflict", 409],
      ["not-found", 404],
      ["unavailable", 503],
      ["forbidden", 403],
    ] as const)
      expect(new CommandError(code, "x").status).toBe(status);

    const inner = new Error("closed");
    const err = new CommandError("unavailable", "down", {
      reason: "provider-network",
      cause: inner,
    });
    expect([err.reason, err.cause]).toEqual(["provider-network", inner]);
    expect(plainFailureMessage("rate_limit_exceeded")).toContain("limiting requests");
    const reasons: readonly CommandErrorReason[] = [
      "rate-limited",
      "provider-auth",
      "provider-quota",
      "context-too-long",
      "provider-unavailable",
      "provider-network",
      "stale-request",
      "database-state",
      "unreachable",
    ];
    for (const reason of reasons) {
      const out = plainErrorFor(
        new CommandError("unavailable", "Failed query: secret", { reason }),
      );
      expect(out).toBe(plainErrorMessage("Failed query: secret", reason));
      expect(out).toBe(plainFailureMessage("Failed query: secret", reason));
    }
    expect(plainErrorFor(new TypeError("Failed to fetch"))).toBe(unreachableMessage);
    expect(plainErrorFor(new TypeError("bad url"))).toBe(genericFailure);
    expect(plainErrorFor(new RangeError("stack"))).toBe(genericFailure);
    expect(plainErrorFor(null)).toBe(genericFailure);
    expect(plainErrorFor("   ")).toBe(genericFailure);
  });

  test("logFailure redacts secrets and SQLSTATE", () => {
    const spy = spyOn(console, "error").mockImplementation(() => {});
    const cap = (cause: unknown) => {
      spy.mockClear();
      logFailure("ctx", cause);
      return String(spy.mock.calls[0]?.[0]);
    };
    try {
      const urlOut = cap(
        new Error("up", { cause: new Error("https://u:hunter2@f/x?kabiro-grant=abc&ok=1") }),
      );
      expect(urlOut).toContain("ok=1");
      expect(urlOut).not.toMatch(/hunter2|abc/);
      expect(cap("Authorization: Bearer secret1234567890")).not.toContain("secret1234");
      expect(cap("x".repeat(5000)).length).toBeLessThan(2100);

      const sqlOut = cap(
        new Error('Failed query: select "secret_token"\nparams: priv', {
          cause: Object.assign(new Error("d"), { code: "40P01" }),
        }),
      );
      expect(sqlOut).toContain("40P01");
      expect(sqlOut).not.toContain("secret_token");

      const hdrOut = cap("X-API-Key: sk-1\nCookie: sid=c1\nSet-Cookie: sid=c2\nX-Request-Id: r1");
      expect(hdrOut).toContain("X-Request-Id: r1");
      expect(hdrOut).not.toMatch(/sk-1|c1|c2/);

      spy.mockClear();
      reportFailure("sync")(new Error("boom"));
      logFailure("resume", new Error("down"), {
        requestId: "r1",
        component: "a b",
        actorId: undefined,
      });
      logFailure("GET /hook?token=sec1", undefined, {
        requestId: "rj",
        cookie: "sec2",
        longField: "z".repeat(500),
        level: "spoof",
      });
      expect(String(spy.mock.calls[0]?.[0])).toContain("sync: Error: boom");
      expect(String(spy.mock.calls[1]?.[0])).toContain('component="a b"');
      const line = String(spy.mock.calls[2]?.[0]);
      expect(line).not.toMatch(/\n|sec1|sec2|level=spoof/);
      expect(line).toContain("requestId=rj");
      expect(line).toContain("cookie=[redacted]");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("api-client protocol boundary", () => {
  test("protocolRequest and apiUpload reject unclassified paths before fetching", async () => {
    const blocked = spyOn(globalThis, "fetch").mockRejectedValue(new Error("blocked"));
    try {
      await expect(protocolRequest(z.unknown(), "/api/projects" as never)).rejects.toThrow(
        "Unclassified",
      );
      await expect(
        apiUpload(z.unknown(), "/api/projects", {
          body: new ArrayBuffer(0),
          mediaType: "text/plain",
          onProgress() {},
          onTransferred() {},
        }),
      ).rejects.toThrow("Only raw Attachment uploads");
      expect(blocked).not.toHaveBeenCalled();
    } finally {
      blocked.mockRestore();
    }
  });
});

describe("static-assets, origin, bounded reads, and compression", () => {
  test("static assets negotiate br/gzip/etag/artwork/fallback and guard hidden paths", () =>
    withTempDir("kabiro-static-", async (root) => {
      await Promise.all([mkdir(`${root}/assets`), mkdir(`${root}/.vite`), mkdir(`${root}/art`)]);
      const code = "console.log('ok');".repeat(100);
      const asset = "assets/app-fixture1.js";
      await Promise.all([
        writeFile(`${root}/${asset}`, code),
        writeFile(`${root}/${asset}.br`, brotliCompressSync(code)),
        writeFile(`${root}/${asset}.gz`, gzipSync(code)),
        writeFile(`${root}/.vite/manifest.json`, "priv"),
        writeFile(`${root}/art/river.jpg`, "img"),
        writeFile(`${root}/index.html`, "Start"),
        writeFile(`${root}/robots.txt`, "plain"),
      ]);
      const serve = createStaticAssets(root);
      const get = (p: string, headers?: HeadersInit, method = "GET") =>
        serve(new Request(`http://kabiro.test/${p}`, { method, ...(headers ? { headers } : {}) }));

      const br = await get(asset, { "accept-encoding": "br, gzip" });
      expect(br.headers.get("content-encoding")).toBe("br");
      expect(brotliDecompressSync(await br.arrayBuffer()).toString()).toBe(code);
      const gz = await get(asset, { "accept-encoding": "br;q=0, gzip;q=1" });
      expect(gunzipSync(await gz.arrayBuffer()).toString()).toBe(code);
      const plain = await get(asset, { "accept-encoding": "br;q=0, gzip;q=0" });
      expect((await get(asset, { "if-none-match": plain.headers.get("etag") ?? "" })).status).toBe(
        304,
      );
      expect((await get(asset, undefined, "HEAD")).body).toBeNull();
      expect((await get(asset, undefined, "POST")).status).toBe(405);
      expect((await get("art/river.jpg")).headers.get("cache-control")).toContain("max-age=3600");
      expect((await get("robots.txt")).headers.get("cache-control")).toBe("no-store");
      expect(await (await get("settings", { accept: "text/html" })).text()).toBe("Start");
      for (const bad of [
        ".vite/manifest.json",
        `${asset}.br`,
        "%00",
        "api/x",
        "internal/x",
        "_rpc/x",
      ])
        expect((await get(bad, { accept: "text/html" })).status).toBe(404);
      expect(kabiroBuildDirectory("/owned")).toBe("/owned");
    }));

  test("kabiroRequestURL, runtime origins, and requireKabiroOrigin", () => {
    for (const pub of [ORIGIN, appRuntimeOrigin(ORIGIN, ID, "app")]) {
      const inc = new URL("/p?v=1", pub);
      inc.protocol = "http:";
      expect(
        kabiroRequestURL(new Request(inc, { headers: { "x-forwarded-proto": "http" } }), ORIGIN)
          .href,
      ).toBe(`${pub}/p?v=1`);
    }
    const spoof = { "x-forwarded-proto": "https", "x-forwarded-host": "kabiro.example.com" };
    for (const inc of ["http://unrelated.example/p", "http://one.two.runtime.kabiro.example.com/p"])
      expect(kabiroRequestURL(new Request(inc, { headers: spoof }), ORIGIN).href).toBe(inc);

    const url = new URL(appRuntimeOrigin("https://kabiro.example:8443", ID, "app-forms-api"));
    expect(runtimeAppOriginRoute("https://kabiro.example:8443", url)).toEqual({
      attemptID: ID,
      channel: "app-forms-api",
    });
    const crossSite = new URL(
      appRuntimeOrigin("https://kabiro.example", ID, "app", "kabiro-preview.invalid"),
    );
    expect(crossSite.hostname).toBe(`${ID.replaceAll("-", "")}-app.kabiro-preview.invalid`);
    expect(
      runtimeAppOriginRoute("https://kabiro.example", crossSite, "kabiro-preview.invalid"),
    ).toEqual({
      attemptID: ID,
      channel: "app",
    });
    expect(runtimeAppOriginRoute("https://kabiro.example", crossSite)).toBeUndefined();
    expect(() => isolatedRuntimeOrigin("https://kabiro.example", "bad.label")).toThrow();
    expect(() => appRuntimeOrigin("https://kabiro.example", "bad-id", "app")).toThrow();

    withEnvSync({ KABIRO_BASE_URL: `${ORIGIN}/` }, () => {
      const req = (o?: string) => new Request(`${ORIGIN}/x`, o ? { headers: { origin: o } } : {});
      expect(requireKabiroOrigin(req(ORIGIN))).toBeUndefined();
      expect(requireKabiroOrigin(req("https://evil.example.com"))?.status).toBe(403);
      expect(requireKabiroOrigin(req())?.status).toBe(403);
    });
  });

  test.each([
    [JSON.stringify({ ok: 1 }), 64, { ok: true, value: { ok: 1 } }],
    [
      JSON.stringify({ p: "x".repeat(80) }),
      32,
      { ok: false, status: 413, error: "Request body is too large." },
    ],
    ["{bad", 64, { ok: false, status: 400, error: "Invalid JSON request body." }],
    [undefined, 64, { ok: false, status: 400, error: "Request body is required." }],
  ] as const)("readBoundedJSON(%s)", async (body, maxBytes, expected) => {
    const req = new Request(
      `${ORIGIN}/api`,
      body === undefined ? { method: "POST" } : { method: "POST", body },
    );
    expect(await readBoundedJSON(req, { maxBytes })).toEqual(expected);
  });

  test.each([readBoundedRequestBody, readBoundedJSON])(
    "%p enforces timeout and abort",
    async (read) => {
      const stalled = () =>
        new Request(`${ORIGIN}/api`, { method: "POST", body: new ReadableStream({ start() {} }) });
      expect(await read(stalled(), { maxBytes: 64, timeoutMs: 25 })).toEqual(
        read === readBoundedRequestBody
          ? { ok: false, reason: "timeout" }
          : { ok: false, status: 408, error: "Request body timed out." },
      );
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("cancelled")), 20);
      await expect(read(stalled(), { maxBytes: 64, signal: ac.signal })).rejects.toThrow(
        "cancelled",
      );
    },
  );

  test.each(["abort", "cancel", "close"] as const)(
    "event stream %s runs all cleanup after a handler throws",
    async (mode) => {
      const ac = new AbortController();
      const calls: number[] = [];
      let close: (() => void) | undefined;
      const stream = createManagedEventStream(ac.signal, (controls) => {
        close = controls.close;
        controls.onClose(() => {
          calls.push(1);
          throw new Error("cleanup failed");
        });
        controls.onClose(() => calls.push(2));
      });
      if (mode === "abort") ac.abort();
      else if (mode === "cancel") await stream.cancel();
      else close?.();
      expect(calls).toEqual([1, 2]);
      expect(await stream.getReader().read()).toEqual({ done: true, value: undefined });
      ac.abort();
      expect(calls).toEqual([1, 2]);
    },
  );

  test.each([
    ["gzip", true],
    ["br, gzip;q=0.8", true],
    ["x-gzip", true],
    ["gzip;q=0", false],
    ["gzip; q=0.0, br", false],
    ["deflate, br", false],
    ["", false],
  ] as const)("acceptsGzip(%s) -> %s", (header, expected) => {
    const req = new Request(
      `${ORIGIN}/api`,
      header ? { headers: { "accept-encoding": header } } : {},
    );
    expect(acceptsGzip(req)).toBe(expected);
  });

  test("compressedJson and compressResponse compress text/json asynchronously and skip binary/q=0", async () => {
    const big = { text: "kabiro ".repeat(600) };
    const reqGzip = new Request(`${ORIGIN}/api`, { headers: { "accept-encoding": "gzip" } });
    const reqNoGzip = new Request(`${ORIGIN}/api`, { headers: { "accept-encoding": "gzip;q=0" } });

    const res = await compressedJson(reqGzip, big);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8"))).toEqual(
      big,
    );

    const plain = await compressedJson(reqNoGzip, big);
    expect(plain.headers.get("content-encoding")).toBeNull();

    const textResp = await compressResponse(
      reqGzip,
      new Response("const x = 1;\n".repeat(400), {
        headers: { "content-type": "text/plain; charset=utf-8", etag: '"v1"' },
      }),
    );
    expect(textResp.headers.get("content-encoding")).toBe("gzip");
    expect(textResp.headers.get("etag")).toBe('"v1"');

    const binResp = await compressResponse(
      reqGzip,
      new Response(new Uint8Array(4096), {
        headers: { "content-type": "application/octet-stream" },
      }),
    );
    expect(binResp.headers.get("content-encoding")).toBeNull();
  });
});
