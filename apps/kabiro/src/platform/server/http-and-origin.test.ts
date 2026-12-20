import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { DrizzleQueryError } from "drizzle-orm";
import { z } from "zod";
import { withEnvSync, withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { apiUpload, protocolRequest } from "../../shared/api-client";
import {
  CommandError,
  type CommandErrorReason,
  genericFailure,
  isUnreachable,
  plainErrorFor,
  plainErrorMessage,
  plainFailureMessage,
  unreachableMessage,
} from "../../shared/command-error";
import {
  appRuntimeOrigin,
  developerIDEOrigin,
  isolatedRuntimeOrigin,
  runtimeAppOriginRoute,
} from "../../shared/runtime-origins";
import { kabiroBuildDirectory } from "./build-directory";
import { compressResponse, isCompressibleContentType, negotiateEncoding } from "./compression";
import { logFailure, reportFailure } from "./failure-log";
import {
  kabiroRequestURL,
  readBoundedJSON,
  readBoundedRequestBody,
  requireKabiroOrigin,
} from "./http";
import { createStaticAssets } from "./static-assets";
import { startKabiroTransport } from "./transport";

const ID = "01994a7d-0000-7000-8000-000000000001";
const ORIGIN = "https://kabiro.example.com";

describe("command-error & failure-log", () => {
  const reload = "This request no longer matches what was saved. Reload and try again.";
  const changed =
    "The work changed while this was running. Check its current status, then try again.";
  const dbMsg =
    "Kabiro could not confirm its saved state. Check the current status before starting another action.";

  test.each([
    ["Server function call failed with status 500", genericFailure],
    ["TypeError: x is undefined", genericFailure],
    ["Request failed with 502", genericFailure],
    ["Release command identity was already used", reload],
    ["This save command belongs to another document", reload],
    ["Build authority changed before dispatch", changed],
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
    expect(isUnreachable(new CommandError("unavailable", "t", { reason: "unreachable" }))).toBe(
      true,
    );
    expect(isUnreachable(new CommandError("unavailable", "t", { reason: "rate-limited" }))).toBe(
      false,
    );
    expect(plainFailureMessage("rate_limit_exceeded")).toContain("limiting requests");
    expect(plainFailureMessage("Kabiro Coding allowance paused subsequent inference.")).toContain(
      "allowance",
    );
    expect(plainErrorMessage("MCP tool namespace collision")).toContain("same name");

    const reasons: readonly CommandErrorReason[] = [
      "rate-limited",
      "provider-auth",
      "provider-quota",
      "context-too-long",
      "provider-unavailable",
      "provider-network",
      "coding-allowance",
      "stale-request",
      "work-changed",
      "namespace-collision",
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

  test("logFailure redacts secrets/SQLSTATE in human and JSON output", () => {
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
        new DrizzleQueryError(
          'select "secret_token"',
          ["priv"],
          Object.assign(new Error("d"), { code: "40P01" }),
        ),
      );
      expect(sqlOut).toContain("40P01");
      expect(sqlOut).not.toContain("secret_token");

      const hdrOut = cap("X-API-Key: sk-1\nCookie: sid=c1\nSet-Cookie: sid=c2\nX-Request-Id: r1");
      expect(hdrOut).toContain("X-Request-Id: r1");
      expect(hdrOut).not.toMatch(/sk-1|c1|c2/);

      spy.mockClear();
      withEnvSync({ KABIRO_LOG_FORMAT: undefined }, () => {
        reportFailure("sync")(new Error("boom"));
        logFailure("resume", new Error("down"), {
          requestId: "r1",
          component: "a b",
          actorId: undefined,
        });
      });
      expect(String(spy.mock.calls[0]?.[0])).toContain("sync: Error: boom");
      expect(String(spy.mock.calls[1]?.[0])).toContain('component="a b"');

      spy.mockClear();
      withEnvSync({ KABIRO_LOG_FORMAT: "json" }, () => {
        logFailure("GET /hook?token=sec1", undefined, {
          requestId: "rj",
          cookie: "sec2",
          longField: "z".repeat(500),
          level: "spoof",
        });
      });
      const line = String(spy.mock.calls[0]?.[0]);
      expect(line).not.toMatch(/\n|sec1|sec2/);
      expect(JSON.parse(line)).toMatchObject({
        level: "error",
        requestId: "rj",
        cookie: "[redacted]",
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("api-client", () => {
  test("protocolRequest validates responses and blocks non-protocol paths", async () => {
    const schema = z.object({ id: z.string() });
    const spy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ error: "Immutable" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ id: "rev" }));
    try {
      await expect(protocolRequest(schema, "/api/auth/sign-in/sso")).rejects.toThrow(
        "unexpected response",
      );
      await expect(protocolRequest(schema, "/api/auth/sign-in/sso")).rejects.toMatchObject({
        status: 409,
      });
      expect(await protocolRequest(schema, "/api/auth/sign-in/sso")).toEqual({ id: "rev" });
    } finally {
      spy.mockRestore();
    }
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

  test("apiUpload reports progress and handles 409/network/malformed errors", async () => {
    const orig = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
    const reqs: Xhr[] = [];
    class Xhr {
      status = 0;
      responseText = "";
      upload: {
        onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void;
        onload?: () => void;
      } = {};
      onload?: () => void;
      onerror?: () => void;
      constructor() {
        reqs.push(this);
      }
      open() {}
      setRequestHeader() {}
      send() {}
      done(s: number, v: unknown) {
        this.status = s;
        this.responseText = JSON.stringify(v);
        this.onload?.();
      }
    }
    Object.defineProperty(globalThis, "XMLHttpRequest", { configurable: true, value: Xhr });
    const up = (
      onProgress: (loaded: number, total: number) => void = () => {},
      onTransferred = () => {},
    ) =>
      apiUpload(z.object({ id: z.string() }), "/api/attachments/x", {
        body: new ArrayBuffer(4),
        mediaType: "text/plain",
        onProgress,
        onTransferred,
      });
    try {
      const prog: number[][] = [];
      let tx = false;
      const p0 = up(
        (l, t) => prog.push([l, t]),
        () => (tx = true),
      );
      reqs[0]?.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 4 });
      reqs[0]?.upload.onload?.();
      reqs[0]?.done(200, { id: "ok" });
      expect([await p0, prog, tx]).toEqual([{ id: "ok" }, [[2, 4]], true]);

      const p1 = up();
      reqs[1]?.done(409, { error: "Upload identity changed" });
      await expect(p1).rejects.toMatchObject({ status: 409 });
      const p2 = up();
      reqs[2]?.onerror?.();
      await expect(p2).rejects.toThrow("Upload confirmation was lost");
      const p3 = up();
      reqs[3]?.done(200, {});
      await expect(p3).rejects.toThrow("unexpected response");
    } finally {
      orig
        ? Object.defineProperty(globalThis, "XMLHttpRequest", orig)
        : Reflect.deleteProperty(globalThis, "XMLHttpRequest");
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
        writeFile(`${root}/robots.txt`, "plain"),
      ]);
      const serve = createStaticAssets(
        root,
        async (r) =>
          new Response(r.method === "HEAD" ? null : "Start", {
            headers: { "cache-control": "no-store" },
          }),
      );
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
        "_server/x",
      ])
        expect((await get(bad, { accept: "text/html" })).status).toBe(404);
      expect(kabiroBuildDirectory("/owned")).toBe("/owned");
    }));

  test("kabiroRequestURL, runtime origins, and requireKabiroOrigin", () => {
    for (const pub of [
      ORIGIN,
      appRuntimeOrigin(ORIGIN, ID, "app"),
      developerIDEOrigin(ORIGIN, ID, 1),
    ]) {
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

  test("readBoundedRequestBody timeout/abort and dual-stack loopback transport", async () => {
    const stalled = () =>
      new Request(`${ORIGIN}/api`, { method: "POST", body: new ReadableStream({ start() {} }) });
    expect(await readBoundedRequestBody(stalled(), { maxBytes: 64, timeoutMs: 25 })).toEqual({
      ok: false,
      reason: "timeout",
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("cancelled")), 20);
    await expect(
      readBoundedRequestBody(stalled(), { maxBytes: 64, signal: ac.signal }),
    ).rejects.toThrow("cancelled");

    const listeners = startKabiroTransport({
      kabiroHost: "127.0.0.1",
      kabiroPort: "0",
      kabiroOrigin: "http://127.0.0.1:0",
      staticAssets: async (r: Request) => new Response(new URL(r.url).pathname),
    } as never);
    try {
      const port = listeners[0]?.port;
      if (port === undefined) throw new Error("Missing port");
      expect(await (await fetch(`http://127.0.0.1:${port}/p`)).text()).toBe("/p");
      expect(await (await fetch(`http://[::1]:${port}/p`)).text()).toBe("/p");
    } finally {
      await Promise.all(listeners.map((l) => l.stop(true)));
    }
  });

  test.each([
    [
      "zstd, br, gzip",
      "zstd",
      (b: ArrayBuffer) => Buffer.from(Bun.zstdDecompressSync(new Uint8Array(b))).toString(),
    ],
    ["br, gzip", "br", (b: ArrayBuffer) => brotliDecompressSync(b).toString()],
    ["br;q=0, gzip;q=1", "gzip", (b: ArrayBuffer) => gunzipSync(b).toString()],
  ] as const)("compressResponse negotiates %s", async (ae, enc, decode) => {
    const payload = JSON.stringify({ data: "repeated-payload-".repeat(200) });
    const res = await compressResponse(
      new Request(`${ORIGIN}/_server/read`, { method: "POST", headers: { "accept-encoding": ae } }),
      new Response(payload, { headers: { "content-type": "application/json", etag: '"s1"' } }),
    );
    expect(res.headers.get("content-encoding")).toBe(enc);
    expect(res.headers.get("etag")).toBe('W/"s1"');
    expect(decode(await res.arrayBuffer())).toBe(payload);
  });

  test.each([
    ["GET", "br", "application/json", "{}", 200, {}],
    ["HEAD", "br", "application/json", "x".repeat(4096), 200, {}],
    ["GET", "br", "text/event-stream", "data: ok\n\n".repeat(200), 200, {}],
    ["GET", "br", "image/jpeg", "x".repeat(4096), 200, {}],
    ["GET", "br", "application/json", "x".repeat(4096), 200, { "content-encoding": "br" }],
    ["GET", "br;q=0", "application/json", "x".repeat(4096), 200, {}],
    ["GET", "br", "text/plain", "x".repeat(4096), 206, {}],
  ] as const)("compressResponse skips (%s %s)", async (method, ae, ct, body, status, extra) => {
    const res = await compressResponse(
      new Request(`${ORIGIN}/api/t`, { method, headers: { "accept-encoding": ae } }),
      new Response(method === "HEAD" ? null : body, {
        status,
        headers: { "content-type": ct, ...extra },
      }),
    );
    expect(res.headers.get("content-encoding")).toBe(
      (extra as Record<string, string>)["content-encoding"] ?? null,
    );
  });

  test("compressResponse flushes streaming responses incrementally", async () => {
    expect(negotiateEncoding("gzip, deflate")).toBe("gzip");
    expect(isCompressibleContentType("application/problem+json")).toBe(true);
    expect(isCompressibleContentType("text/event-stream")).toBe(false);
    let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
    const enc = new TextEncoder();
    const res = await compressResponse(
      new Request(`${ORIGIN}/_server/s`, {
        method: "POST",
        headers: { "accept-encoding": "gzip" },
      }),
      new Response(
        new ReadableStream({
          start(c) {
            ctrl = c;
            c.enqueue(enc.encode(`first:${"a".repeat(2048)}\n`));
          },
        }),
        { headers: { "content-type": "text/plain", "x-server-function-format": "0" } },
      ),
    );
    const reader = res.body?.getReader();
    if (!reader) throw new Error("Missing reader");
    const first = await reader.read();
    expect(first.done).toBe(false);
    ctrl?.enqueue(enc.encode(`second:${"b".repeat(2048)}\n`));
    ctrl?.close();
    const chunks: Uint8Array[] = first.value ? [first.value] : [];
    for (let n = await reader.read(); !n.done; n = await reader.read()) chunks.push(n.value);
    expect(gunzipSync(Buffer.concat(chunks)).toString()).toBe(
      `first:${"a".repeat(2048)}\nsecond:${"b".repeat(2048)}\n`,
    );
  });
});
