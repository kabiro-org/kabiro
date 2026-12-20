import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { DrizzleQueryError } from "drizzle-orm";
import { z } from "zod";
import { withEnvSync, withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { fixtureValue } from "../../../../../test/fixtures/value";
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
import { type LogContext, logFailure, reportFailure } from "./failure-log";
import {
  kabiroRequestURL,
  readBoundedJSON,
  readBoundedRequestBody,
  requireKabiroOrigin,
} from "./http";
import { createStaticAssets } from "./static-assets";
import { startKabiroTransport } from "./transport";

const ID = "01994a7d-0000-7000-8000-000000000001";
const KABIRO_ORIGIN = "https://kabiro.example.com";

const expectContains = (
  text: string,
  present: readonly string[],
  absent: readonly string[] = [],
) => {
  for (const s of present) expect(text).toContain(s);
  for (const s of absent) expect(text).not.toContain(s);
};

describe("command-error", () => {
  const reload = "This request no longer matches what was saved. Reload and try again.";
  const changed =
    "The work changed while this was running. Check its current status, then try again.";
  const dbMsg =
    "Kabiro could not confirm its saved state. Check the current status before starting another action.";
  const expectedByReason: Record<CommandErrorReason, string> = {
    "rate-limited":
      "The model provider is limiting requests right now. Wait a minute, then retry. Your work is safe.",
    "provider-auth":
      "The model provider rejected Kabiro's credentials. Ask a System Manager to check the model connection, then retry. Your work is safe.",
    "provider-quota":
      "The model provider reports that the account has no quota left. Ask a System Manager to check the provider account, then retry. Your work is safe.",
    "context-too-long":
      "This conversation is too long for the model. Start a new conversation or shorten the request. Your work is safe.",
    "provider-unavailable":
      "The model provider is temporarily unavailable. Wait a minute, then retry. Your work is safe.",
    "provider-network":
      "Kabiro lost its connection to the model provider. Wait a minute, then retry. Your work is safe.",
    "coding-allowance":
      "The Coding allowance is used up. Your code is kept. Resume after the allowance resets or is raised.",
    "stale-request": reload,
    "work-changed": changed,
    "namespace-collision":
      "Two connected tools have the same name. Disable one of them in Settings.",
    "database-state": dbMsg,
    unreachable: unreachableMessage,
  };

  test("plainErrorMessage & plainFailureMessage map transport, bookkeeping, SQL, passthrough, and provider failures", () => {
    const groups: ReadonlyArray<readonly [readonly string[], string]> = [
      [
        [
          "Server function call failed with status 500",
          "TypeError: x is undefined",
          "a is not a function",
          "Cannot read properties of undefined (reading 'id')",
          "Request failed with 502",
        ],
        genericFailure,
      ],
      [
        [
          "Release command identity was already used",
          "The implementation command identity was reused with different input",
          "This save command belongs to another document",
          "Policy command changed input",
          "Checks retry changed target",
          "This editing request identity has different input.",
          "Media identity changed its original content",
          "This action key already created a different Ticket.",
        ],
        reload,
      ],
      [
        [
          "Build authority changed before dispatch",
          "Agent turn ownership expired before settlement",
          "Browser no longer owns this Build execution",
          "Monitoring diagnosis lost execution ownership",
        ],
        changed,
      ],
    ];
    for (const [inputs, expected] of groups)
      for (const raw of inputs) expect(plainErrorMessage(raw)).toBe(expected);

    for (const keep of [
      "Name is already used in this Project.",
      "Prerequisites must be delivered before implementation: Fix network error 429 overloaded",
      "Skill publication outcome is unconfirmed",
      "Your message was saved. The response outcome is unconfirmed; no request was replayed.",
      "Browser recovery storage is unavailable. Unconfirmed requests are retained.",
      "A mirror operation is unconfirmed. Check Forgejo and reload before another change.",
      "The Ticket changed. Review the current requirements before implementing.",
      "Choose a model from the approved catalogue",
      "Enter a commit message",
    ])
      expect(plainErrorMessage(keep)).toBe(keep);
    expect(plainErrorMessage("This Runtime Attempt is not connected.")).toBe(
      "This workspace is not connected.",
    );
    for (const msg of ["Failed to fetch", "NetworkError when attempting to fetch resource."])
      expect(plainErrorMessage(msg)).toContain("could not reach the server");
    expect(plainErrorMessage("MCP tool namespace collision")).toContain("same name");
    const rawSql =
      'Failed query: select "secret_token" from "kabiro"."agent_turn" where "secret_token" = $1\nparams: private-lease-529,private-key';
    expect([plainErrorMessage(rawSql), plainFailureMessage(rawSql)]).toEqual([dbMsg, dbMsg]);
    const rateOut = plainFailureMessage(
      "rate_limit_exceeded: Your requests to gpt-5.6-terra in swedencentral have exceeded token rate limit.",
    );
    expectContains(rateOut, ["limiting requests"], ["rate_limit_exceeded"]);
    expect(
      plainFailureMessage(
        "Kabiro Coding allowance paused subsequent inference. Existing code is retained; resume explicitly after reset or an allowance increase.",
      ),
    ).toBe(expectedByReason["coding-allowance"]);
    expect(plainFailureMessage("Build authority changed before dispatch")).toContain(
      "changed while this was running",
    );
  });

  test("CommandError construction, reasons, reachability, and plainErrorFor fallbacks", () => {
    for (const [code, status] of [
      ["invalid", 400],
      ["conflict", 409],
      ["not-found", 404],
      ["unavailable", 503],
      ["forbidden", 403],
    ] as const) {
      const err = new CommandError(code, "Something went wrong.");
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(CommandError);
      expect({
        name: err.name,
        code: err.code,
        status: err.status,
        message: err.message,
        reason: err.reason,
        cause: err.cause,
      }).toEqual({
        name: "CommandError",
        code,
        status,
        message: "Something went wrong.",
        reason: undefined,
        cause: undefined,
      });
    }
    const inner = new Error("socket closed");
    const withMeta = new CommandError("unavailable", "upstream disconnected", {
      reason: "provider-network",
      cause: inner,
    });
    expect([withMeta.status, withMeta.reason, withMeta.cause]).toEqual([
      503,
      "provider-network",
      inner,
    ]);
    expect(
      isUnreachable(new CommandError("unavailable", "gateway timeout", { reason: "unreachable" })),
    ).toBe(true);
    expect(
      isUnreachable(new CommandError("unavailable", "rate limit", { reason: "rate-limited" })),
    ).toBe(false);

    for (const [reason, expected] of Object.entries(expectedByReason) as [
      CommandErrorReason,
      string,
    ][]) {
      const raw =
        reason === "database-state"
          ? "Failed to fetch"
          : 'Failed query: select "secret" from "tokens"';
      expect(plainErrorFor(new CommandError("unavailable", raw, { reason }))).toBe(expected);
      expect([plainErrorMessage(raw, reason), plainFailureMessage(raw, reason)]).toEqual([
        expected,
        expected,
      ]);
    }
    const quoted =
      "Prerequisites must be delivered before implementation: Fix network error 429 overloaded";
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      [new CommandError("conflict", "Build authority changed before dispatch"), changed],
      [
        new CommandError("invalid", "Name is already used in this Project."),
        "Name is already used in this Project.",
      ],
      [new CommandError("conflict", quoted), quoted],
      [new TypeError("Failed to construct 'URL': Invalid URL"), genericFailure],
      [new RangeError("Maximum call stack size exceeded"), genericFailure],
      [new TypeError("Failed to fetch"), unreachableMessage],
      [new Error("TypeError: x is undefined"), genericFailure],
      [new Error("Failed query: select 1"), dbMsg],
      [new Error("This Runtime Attempt is not connected."), "This workspace is not connected."],
      ["Failed to fetch", unreachableMessage],
      ["Name is already used.", "Name is already used."],
    ];
    for (const [value, expected] of cases) expect(plainErrorFor(value)).toBe(expected);
    for (const blank of [
      new CommandError("unavailable", ""),
      new CommandError("unavailable", "   "),
      new Error(""),
      "",
      "   ",
      null,
      undefined,
      42,
      { message: "ignored object" },
    ])
      expect(plainErrorFor(blank)).toBe(genericFailure);
  });
});

describe("failure-log", () => {
  test("logFailure redacts secrets/SQLSTATE and formats human & JSON output", () => {
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    const capture = (cause: unknown) => {
      errorLog.mockClear();
      logFailure("ctx", cause);
      return String(errorLog.mock.calls[0]?.[0]);
    };
    try {
      expectContains(
        capture(
          new Error("upstream said no", {
            cause: new Error("GET https://u:hunter2@forge/x?kabiro-grant=abc123&ok=1"),
          }),
        ),
        ["upstream said no", "caused by Error", "ok=1"],
        ["hunter2", "abc123"],
      );
      expect(capture("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).not.toContain(
        "abcdefghij",
      );
      expect(capture("x".repeat(5000)).length).toBeLessThan(2100);

      expectContains(
        capture(
          new DrizzleQueryError(
            'select "secret_token" from "kabiro"."agent_turn" where "secret_token" = $1',
            ["private-lease", "private-provider-key"],
            Object.assign(new Error("private-error-detail"), { code: "40P01" }),
          ),
        ),
        ["40P01", "at "],
        ["private-", "secret_token"],
      );

      expectContains(
        capture(
          "X-API-Key: sk-live-secret-999\nCookie: __Host-session=sess-secret-123; theme=dark\nSet-Cookie: __Host-session=new-secret-456; Path=/; HttpOnly; Secure\nX-Request-Id: req-visible",
        ),
        [
          "X-API-Key: [redacted]",
          "Cookie: [redacted]",
          "Set-Cookie: [redacted]",
          "X-Request-Id: req-visible",
        ],
        ["sk-live-secret-999", "sess-secret-123", "new-secret-456"],
      );

      expectContains(
        capture(
          JSON.stringify({
            "x-api-key": "sk-json-secret",
            cookie: "sid=json-cookie-secret; note=it's",
            "set-cookie": ["sid=array-secret; HttpOnly", "csrf=array-csrf"],
            authorization: "Basic dXNlcjpwYXNz",
            requestId: "req-json-visible",
          }),
        ),
        ['"requestId":"req-json-visible"'],
        ["sk-json-secret", "json-cookie-secret", "array-secret", "array-csrf", "dXNlcjpwYXNz"],
      );

      errorLog.mockClear();
      withEnvSync({ KABIRO_LOG_FORMAT: undefined }, () => {
        reportFailure("release reconcile")(new Error("boom"));
        const meta: LogContext = {
          requestId: "req-1",
          attemptId: "att-2",
          changeId: "chg-3",
          workspaceId: "ws-4",
          projectId: "proj-5",
          userId: "usr-6",
          component: "runtime controller",
          actorId: undefined,
          releaseId: null,
        };
        logFailure("workspace resume", new Error("actor unreachable"), meta);
        reportFailure("release sync", { projectId: "proj-9", requestId: "req-9" })(
          new Error("sync timeout"),
        );
        logFailure("verification.failed", new Error("exit code 1"), { changeId: "chg-8" });
      });
      expect(String(errorLog.mock.calls[0]?.[0])).toContain("release reconcile: Error: boom");
      const first = String(errorLog.mock.calls[1]?.[0]);
      expect(first).toStartWith("[kabiro] workspace resume ");
      expectContains(
        first,
        [
          "requestId=req-1",
          "attemptId=att-2",
          "changeId=chg-3",
          "workspaceId=ws-4",
          "projectId=proj-5",
          "userId=usr-6",
          'component="runtime controller"',
          ": Error: actor unreachable",
        ],
        ["actorId", "releaseId"],
      );
      expect(String(errorLog.mock.calls[2]?.[0])).toContain(
        "[kabiro] release sync projectId=proj-9 requestId=req-9: Error: sync timeout",
      );
      expect(String(errorLog.mock.calls[3]?.[0])).toContain(
        "[kabiro] verification.failed changeId=chg-8: Error: exit code 1",
      );

      errorLog.mockClear();
      withEnvSync({ KABIRO_LOG_FORMAT: "json" }, () => {
        logFailure("http.request GET /hook?token=event-secret-1", undefined, {
          requestId: "req-json-1",
          projectId: "proj-json-2",
          component: "gateway",
          durationMs: 18,
          path: "/callback?api_key=path-secret-2&ok=1",
          headerPreview: "X-Api-Key: hdr-secret-3\nCookie: sid=cookie-secret-4\nHost: kabiro.local",
          cookie: "direct-cookie-secret-5",
          longField: "z".repeat(1000),
          level: "spoofed",
          event: "spoofed",
          timestamp: "spoofed",
        });
        const nested = new Error(
          "outer failed with Set-Cookie: sid=nested-cookie-secret-6; HttpOnly",
          {
            cause: new Error("inner failed with X-Api-Key: nested-api-secret-7", {
              cause: {
                headers: { cookie: "deep-cookie-secret-8", "x-api-key": "deep-key-secret-9" },
              },
            }),
          },
        );
        reportFailure("upstream call", {
          requestId: "req-json-2",
          workspaceId: "ws-json-3",
          userId: "usr-json-4",
        })(nested);
      });

      const line0 = String(errorLog.mock.calls[0]?.[0]);
      expectContains(
        line0,
        [],
        [
          "\n",
          "event-secret-1",
          "path-secret-2",
          "hdr-secret-3",
          "cookie-secret-4",
          "direct-cookie-secret-5",
        ],
      );
      const p0 = JSON.parse(line0) as Record<string, unknown>;
      expect(typeof p0["timestamp"]).toBe("string");
      expect(p0).toMatchObject({
        level: "error",
        event: "http.request GET /hook?token=[redacted]",
        requestId: "req-json-1",
        projectId: "proj-json-2",
        component: "gateway",
        durationMs: 18,
        path: "/callback?api_key=[redacted]&ok=1",
        headerPreview: "X-Api-Key: [redacted] Cookie: [redacted] Host: kabiro.local",
        cookie: "[redacted]",
      });
      expect(String(p0["longField"]).length).toBeLessThanOrEqual(257);
      expect(p0["cause"]).toBeUndefined();

      const line1 = String(errorLog.mock.calls[1]?.[0]);
      expectContains(
        line1,
        [],
        [
          "\n",
          "nested-cookie-secret-6",
          "nested-api-secret-7",
          "deep-cookie-secret-8",
          "deep-key-secret-9",
        ],
      );
      const p1 = JSON.parse(line1) as Record<string, unknown>;
      expect(p1).toMatchObject({
        level: "error",
        event: "upstream call",
        requestId: "req-json-2",
        workspaceId: "ws-json-3",
        userId: "usr-json-4",
      });
      expectContains(String(p1["cause"]), [
        "outer failed with Set-Cookie: [redacted]",
        "inner failed with X-Api-Key: [redacted]",
        '"cookie":"[redacted]"',
        '"x-api-key":"[redacted]"',
      ]);
    } finally {
      errorLog.mockRestore();
    }
  });
});

describe("api-client", () => {
  function uploadFixture() {
    const original = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
    const requests: RequestFixture[] = [];
    class RequestFixture {
      method = "";
      path = "";
      headers: Record<string, string> = {};
      body?: ArrayBuffer;
      status = 0;
      responseText = "";
      upload: {
        onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void;
        onload?: () => void;
      } = {};
      onload?: () => void;
      onerror?: () => void;
      constructor() {
        requests.push(this);
      }
      open(m: string, p: string) {
        [this.method, this.path] = [m, p];
      }
      setRequestHeader(k: string, v: string) {
        this.headers[k] = v;
      }
      send(b: ArrayBuffer) {
        this.body = b;
      }
      complete(status: number, value: unknown) {
        [this.status, this.responseText] = [status, JSON.stringify(value)];
        this.onload?.();
      }
    }
    Object.defineProperty(globalThis, "XMLHttpRequest", {
      configurable: true,
      value: RequestFixture,
    });
    return {
      requests,
      restore: () =>
        original
          ? Object.defineProperty(globalThis, "XMLHttpRequest", original)
          : Reflect.deleteProperty(globalThis, "XMLHttpRequest"),
    };
  }

  test("protocolRequest validates responses, preserves server errors, and refuses non-protocol paths", async () => {
    const schema = z.object({ id: z.string() });
    const fetchSpy = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ error: "Revision is immutable" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ id: "revision" }));
    try {
      await expect(protocolRequest(schema, "/api/auth/sign-in/sso")).rejects.toThrow(
        "Kabiro returned an unexpected response.",
      );
      await expect(protocolRequest(schema, "/api/auth/sign-in/sso")).rejects.toMatchObject({
        message: "Revision is immutable",
        status: 409,
      });
      await expect(protocolRequest(schema, "/api/auth/sign-in/sso")).resolves.toEqual({
        id: "revision",
      });
    } finally {
      fetchSpy.mockRestore();
    }
    const blocked = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("Must not reach network"),
    );
    try {
      for (const path of [
        "/api/projects",
        "/api/changes/owned/agent/start",
        "https://foreign.test/api/auth/sign-out",
      ]) {
        await expect(
          protocolRequest(z.unknown(), path as Parameters<typeof protocolRequest>[1]),
        ).rejects.toThrow("Unclassified browser HTTP operation");
        await expect(
          apiUpload(z.unknown(), path, {
            body: new ArrayBuffer(0),
            mediaType: "text/plain",
            onProgress() {},
            onTransferred() {},
          }),
        ).rejects.toThrow("Only raw Attachment uploads");
      }
      expect(blocked).not.toHaveBeenCalled();
    } finally {
      blocked.mockRestore();
    }
  });

  test("apiUpload reports progress, preserves errors, and rejects lost/malformed outcomes", async () => {
    const fixture = uploadFixture();
    const schema = z.object({ id: z.string() });
    const startUpload = (opts: Partial<Parameters<typeof apiUpload>[2]> = {}) =>
      apiUpload(schema, "/api/attachments/owned", {
        body: new ArrayBuffer(0),
        mediaType: "text/plain",
        onProgress() {},
        onTransferred() {},
        ...opts,
      });
    try {
      const progress: number[][] = [];
      let [transferred, settled] = [false, false];
      const body = new ArrayBuffer(4);
      const promise = startUpload({
        body,
        onProgress: (l, tot) => progress.push([l, tot]),
        onTransferred: () => {
          transferred = true;
        },
      }).then((v) => {
        settled = true;
        return v;
      });
      const req = fixtureValue(fixture.requests[0], "requests[0]");
      expect(req).toMatchObject({
        method: "PUT",
        path: "/api/attachments/owned",
        headers: { "content-type": "text/plain" },
        body,
      });
      req.upload.onprogress?.({ lengthComputable: false, loaded: 2, total: 0 });
      req.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 4 });
      expect(progress).toEqual([[2, 4]]);
      req.upload.onload?.();
      await Promise.resolve();
      expect([transferred, settled]).toEqual([true, false]);
      req.complete(200, { id: "owned" });
      await expect(promise).resolves.toEqual({ id: "owned" });

      const conflict = startUpload();
      fixtureValue(fixture.requests[1], "requests[1]").complete(409, {
        error: "Upload identity changed",
      });
      await expect(conflict).rejects.toMatchObject({
        status: 409,
        message: "This request no longer matches what was saved. Reload and try again.",
      });

      for (const [kind, msg] of [
        ["network", "Upload confirmation was lost. Retry the same file request."],
        ["invalid", "Kabiro returned an unexpected response."],
      ] as const) {
        const p = startUpload();
        const cur = fixtureValue(fixture.requests.at(-1), "requests.at(-1)");
        if (kind === "network") cur.onerror?.();
        else cur.complete(200, {});
        await expect(p).rejects.toThrow(msg);
      }
      expect(fixture.requests).toHaveLength(4);
    } finally {
      fixture.restore();
    }
  });
});

describe("static-assets and build-directory", () => {
  test("built assets negotiate compression, ETags, artwork caching, and Start shell fallback", () =>
    withTempDir("kabiro-static-", async (root) => {
      await Promise.all([mkdir(`${root}/assets`), mkdir(`${root}/.vite`), mkdir(`${root}/art`)]);
      const code = "console.log('owned asset');".repeat(100);
      const asset = "assets/app-fixture1.js";
      await Promise.all([
        writeFile(`${root}/${asset}`, code),
        writeFile(`${root}/${asset}.br`, brotliCompressSync(code)),
        writeFile(`${root}/${asset}.gz`, gzipSync(code)),
        writeFile(`${root}/.vite/manifest.json`, "private build metadata"),
        writeFile(`${root}/art/river.jpg`, "painting"),
        writeFile(`${root}/robots.txt`, "plain"),
      ]);
      const fallbackPaths: string[] = [];
      const serve = createStaticAssets(root, async (request) => {
        fallbackPaths.push(new URL(request.url).pathname);
        return new Response(request.method === "HEAD" ? null : "Start document", {
          headers: { "cache-control": "no-store" },
        });
      });
      const get = (path: string, headers?: HeadersInit, method = "GET") =>
        serve(
          new Request(`http://kabiro.test/${path}`, { method, ...(headers ? { headers } : {}) }),
        );

      const br = await get(asset, { "accept-encoding": "br, gzip" });
      expect([br.headers.get("content-encoding"), br.headers.get("vary")]).toEqual([
        "br",
        "Accept-Encoding",
      ]);
      expect(br.headers.get("content-type")).toContain("javascript");
      expect(br.headers.get("cache-control")).toContain("immutable");
      expect(brotliDecompressSync(await br.arrayBuffer()).toString()).toBe(code);

      const gzip = await get(asset, { "accept-encoding": "br;q=0, gzip;q=1" });
      expect(gzip.headers.get("content-encoding")).toBe("gzip");
      expect(gunzipSync(await gzip.arrayBuffer()).toString()).toBe(code);

      const plain = await get(asset, { "accept-encoding": "br;q=0, gzip;q=0" });
      expect(plain.headers.has("content-encoding")).toBe(false);
      expect(await plain.text()).toBe(code);
      expect(
        (await get(asset, { "if-none-match": fixtureValue(plain.headers.get("etag"), "etag") }))
          .status,
      ).toBe(304);
      expect((await get(asset, undefined, "HEAD")).body).toBeNull();
      expect((await get(asset, undefined, "POST")).status).toBe(405);

      const art = await get("art/river.jpg");
      expect(art.headers.get("cache-control")).toBe(
        "public, max-age=3600, stale-while-revalidate=86400",
      );
      expect(
        (
          await get("art/river.jpg", {
            "if-none-match": fixtureValue(art.headers.get("etag"), "art etag"),
          })
        ).status,
      ).toBe(304);
      expect((await get("robots.txt")).headers.get("cache-control")).toBe("no-store");

      fallbackPaths.length = 0;
      for (const path of ["", "settings", "projects/owned/tickets/owned", "missing"]) {
        const res = await get(path, { accept: "text/html" });
        expect([await res.text(), res.headers.get("cache-control")]).toEqual([
          "Start document",
          "no-store",
        ]);
      }
      expect(fallbackPaths).toHaveLength(4);
      for (const path of [
        ".vite/manifest.json",
        "assets/missing.js",
        `${asset}.br`,
        "%00",
        "api/missing",
        "internal/missing",
        "_server/missing",
        "src/missing",
        "assets/missing",
        "assets/old.js",
      ])
        expect((await get(path, { accept: "text/html" })).status).toBe(404);
      expect(fallbackPaths).toHaveLength(4);
      expect((await get("projects/owned", undefined, "POST")).status).toBe(405);
      expect((await get("projects/owned")).status).toBe(404);
      expect((await get("", undefined, "HEAD")).body).toBeNull();
    }));

  test("kabiroBuildDirectory keeps packaged default and explicit owned artifacts separate", () => {
    expect(kabiroBuildDirectory("")).toBe(new URL("../../../dist", import.meta.url).pathname);
    expect(kabiroBuildDirectory("/owned/proof/build")).toBe("/owned/proof/build");
    expect(kabiroBuildDirectory("/owned/proof/build")).not.toBe(kabiroBuildDirectory(""));
  });
});

describe("request-origin, runtime-origins, http, and http-listener", () => {
  test("kabiroRequestURL preserves configured public origins without trusting forwarded headers", () => {
    for (const pub of [
      KABIRO_ORIGIN,
      appRuntimeOrigin(KABIRO_ORIGIN, ID, "app"),
      developerIDEOrigin(KABIRO_ORIGIN, ID, 1),
    ]) {
      const inc = new URL("/runtime/path?version=1", pub);
      inc.protocol = "http:";
      const req = new Request(inc, {
        headers: { "x-forwarded-proto": "http", "x-forwarded-host": "other.example" },
      });
      expect(kabiroRequestURL(req, KABIRO_ORIGIN).href).toBe(`${pub}/runtime/path?version=1`);
    }
    const spoof = {
      "x-forwarded-proto": "https",
      "x-forwarded-host": "kabiro.example.com",
      forwarded: "proto=https;host=kabiro.example.com",
    };
    for (const inc of [
      "http://kabiro-internal.kabiro.svc:3000/path",
      "http://unrelated.example/path",
      "http://kabiro.example.com.unrelated.example/path",
      "http://one.two.runtime.kabiro.example.com/path",
      "http://kabiro.example.com:8443/path",
      "http://one.runtime.kabiro.example.com:8443/path",
    ])
      expect(kabiroRequestURL(new Request(inc, { headers: spoof }), KABIRO_ORIGIN).href).toBe(inc);

    const local = new Request("http://127.0.0.1:58000/path", {
      headers: { "x-forwarded-proto": "https" },
    });
    expect([
      kabiroRequestURL(local, "http://127.0.0.1:58000").href,
      kabiroRequestURL(local).href,
    ]).toEqual([local.url, local.url]);
    for (const pub of ["https://kabiro.example.com:8443", "https://127.0.0.1:58000"]) {
      const ed = developerIDEOrigin(pub, ID, 1);
      const inc = new URL("/editor/route", ed);
      inc.protocol = "http:";
      expect(kabiroRequestURL(new Request(inc), pub).href).toBe(`${ed}/editor/route`);
      inc.port = "58001";
      expect(kabiroRequestURL(new Request(inc), pub).href).toBe(inc.href);
    }
  });

  test("runtime origins obey DNS bounds, loopback isolation, and route parsing", () => {
    expect(appRuntimeOrigin(KABIRO_ORIGIN, ID, "app")).toBe(
      "https://01994a7d000070008000000000000001-app.runtime.kabiro.example.com",
    );
    expect(developerIDEOrigin(KABIRO_ORIGIN, ID, 1)).toBe(
      "https://01994a7d000070008000000000000001-1-editor.runtime.kabiro.example.com",
    );
    for (const v of [
      appRuntimeOrigin(KABIRO_ORIGIN, ID, "app"),
      developerIDEOrigin(KABIRO_ORIGIN, ID, Number.MAX_SAFE_INTEGER),
    ]) {
      const host = new URL(v).hostname;
      expect(host.endsWith(".runtime.kabiro.example.com")).toBe(true);
      expect(host.slice(0, -".runtime.kabiro.example.com".length)).not.toContain(".");
      expect(host.split(".")[0]?.length).toBeLessThanOrEqual(63);
    }
    expect(appRuntimeOrigin("http://127.0.0.1:58000", ID, "app")).toBe(
      "http://01994a7d000070008000000000000001-app.runtime.localhost:58000",
    );
    expect(appRuntimeOrigin("https://kabiro.localhost", ID, "app")).toBe(
      "https://01994a7d000070008000000000000001-app.runtime.kabiro.localhost",
    );
    expect(appRuntimeOrigin("http://127.0.0.1:58000", ID, "app")).not.toBe(
      appRuntimeOrigin("http://127.0.0.1:58000", ID, "ide"),
    );
    expect(developerIDEOrigin("http://127.0.0.1:58000", ID, 1)).not.toBe(
      developerIDEOrigin("http://127.0.0.1:58001", ID, 1),
    );
    for (const label of ["other.example", "user@host", "-invalid", "a".repeat(64)])
      expect(() => isolatedRuntimeOrigin("https://kabiro.example", label)).toThrow();

    const kabiro = "https://kabiro.example:8443";
    for (const channel of ["app", "app-forms-api", "app-forms-admin", `app-${"a".repeat(27)}`]) {
      const url = new URL(appRuntimeOrigin(kabiro, ID, channel));
      expect(url.hostname.split(".")[0]?.length).toBeLessThanOrEqual(63);
      expect(runtimeAppOriginRoute(kabiro, url)).toEqual({ attemptID: ID, channel });
      const otherPort = new URL(url);
      otherPort.port = "9443";
      const foreign = new URL(url);
      foreign.hostname += ".foreign.example";
      expect([
        runtimeAppOriginRoute(kabiro, otherPort),
        runtimeAppOriginRoute(kabiro, foreign),
      ]).toEqual([undefined, undefined]);
    }
    expect(appRuntimeOrigin(kabiro, ID, "app-forms-api")).not.toBe(
      appRuntimeOrigin(kabiro, ID, "app-forms-admin"),
    );
    expect(() => appRuntimeOrigin(kabiro, ID, "app-other.example")).toThrow();
    expect(() => appRuntimeOrigin(kabiro, "not-an-attempt", "app")).toThrow();
  });

  test("requireKabiroOrigin accepts only exact origin and rejects malformed values", () =>
    withEnvSync({ KABIRO_BASE_URL: "https://kabiro.example.com/" }, () => {
      const req = (origin?: string) =>
        new Request("https://kabiro.example.com/x", origin ? { headers: { origin } } : {});
      expect(requireKabiroOrigin(req(KABIRO_ORIGIN))).toBeUndefined();
      for (const bad of ["https://evil.example.com", "null", undefined])
        expect(requireKabiroOrigin(req(bad))?.status).toBe(403);
      expect(
        requireKabiroOrigin(req("https://injected.example.com"), "https://injected.example.com"),
      ).toBeUndefined();
      expect(requireKabiroOrigin(req(KABIRO_ORIGIN), "https://injected.example.com")?.status).toBe(
        403,
      );
    }));

  test.each([
    [
      "valid bounded JSON",
      JSON.stringify({ hello: "world" }),
      64,
      { ok: true, value: { hello: "world" } },
    ],
    [
      "payload exceeding maxBytes -> 413",
      JSON.stringify({ pad: "x".repeat(100) }),
      32,
      { ok: false, status: 413, error: "Request body is too large." },
    ],
    [
      "malformed JSON -> 400",
      "{not-json",
      64,
      { ok: false, status: 400, error: "Invalid JSON request body." },
    ],
    [
      "missing body -> 400",
      undefined,
      64,
      { ok: false, status: 400, error: "Request body is required." },
    ],
  ] as const)("readBoundedJSON %s", async (_name, body, maxBytes, expected) => {
    const req = new Request(
      "https://kabiro.example.com/api",
      body === undefined ? { method: "POST" } : { method: "POST", body },
    );
    expect(await readBoundedJSON(req, { maxBytes })).toEqual(expected);
  });

  test("readBoundedRequestBody enforces timeout and abort signal on stalled streams", async () => {
    const stalled = () =>
      new Request("https://kabiro.example.com/api", {
        method: "POST",
        body: new ReadableStream({ start() {} }),
      });
    expect(await readBoundedRequestBody(stalled(), { maxBytes: 64, timeoutMs: 25 })).toEqual({
      ok: false,
      reason: "timeout",
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("client cancelled")), 20);
    await expect(
      readBoundedRequestBody(stalled(), { maxBytes: 64, signal: ac.signal }),
    ).rejects.toThrow("client cancelled");
  });

  test.each(["127.0.0.1", "0.0.0.0"])(
    "startKabiroTransport(%s) serves local runtime origins over IPv4 and IPv6 loopback",
    async (hostname) => {
      const listeners = startKabiroTransport({
        kabiroHost: hostname,
        kabiroPort: "0",
        kabiroOrigin: "http://127.0.0.1:0",
        staticAssets: async (request: Request) => new Response(new URL(request.url).pathname),
      } as never);
      try {
        const port = listeners[0]?.port;
        if (port === undefined) throw new Error("Missing Kabiro TCP listener");
        expect(await (await fetch(`http://127.0.0.1:${port}/probe`)).text()).toBe("/probe");
        expect(await (await fetch(`http://[::1]:${port}/probe`)).text()).toBe("/probe");
        expect(listeners.map((l) => l.hostname)).toEqual([hostname, "::1"]);
      } finally {
        await Promise.all(listeners.map((l) => l.stop(true)));
      }
    },
  );

  test.each([
    [
      "zstd, br, gzip",
      "application/json",
      "zstd",
      (b: ArrayBuffer) => Buffer.from(Bun.zstdDecompressSync(new Uint8Array(b))).toString(),
    ],
    ["br, gzip", "application/json", "br", (b: ArrayBuffer) => brotliDecompressSync(b).toString()],
    [
      "br;q=0, gzip;q=1",
      "text/html; charset=utf-8",
      "gzip",
      (b: ArrayBuffer) => gunzipSync(b).toString(),
    ],
  ] as const)(
    "compressResponse negotiates %s on %s with >80% wire reduction",
    async (acceptEncoding, contentType, expectedEnc, decode) => {
      const payload = JSON.stringify({
        items: Array.from({ length: 60 }, (_, i) => ({
          id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          title: `Ticket item ${i}`,
          state: "in-progress",
          description: "Repeated structured payload representing board and ticket responses.",
        })),
      });
      const res = await compressResponse(
        new Request("https://kabiro.example.com/_server/read", {
          method: "POST",
          headers: { "accept-encoding": acceptEncoding },
        }),
        new Response(payload, { headers: { "content-type": contentType, etag: '"strong-1"' } }),
      );
      expect(res.headers.get("content-encoding")).toBe(expectedEnc);
      expect(res.headers.get("vary")).toContain("Accept-Encoding");
      expect(res.headers.get("etag")).toBe('W/"strong-1"');
      const wire = await res.arrayBuffer();
      expect(wire.byteLength).toBeLessThan(Buffer.byteLength(payload) * 0.2);
      expect(decode(wire)).toBe(payload);
    },
  );

  test.each([
    ["tiny body", "GET", "br, gzip", "application/json", "{}", 200, {}],
    ["HEAD request", "HEAD", "br, gzip", "application/json", "x".repeat(4096), 200, {}],
    ["SSE stream", "GET", "br, gzip", "text/event-stream", "data: ok\n\n".repeat(300), 200, {}],
    ["binary image", "GET", "br, gzip", "image/jpeg", "x".repeat(4096), 200, {}],
    [
      "already encoded",
      "GET",
      "br, gzip",
      "application/json",
      "x".repeat(4096),
      200,
      { "content-encoding": "br" },
    ],
    ["opt-out q=0", "GET", "br;q=0, gzip;q=0", "application/json", "x".repeat(4096), 200, {}],
    ["206 partial", "GET", "br, gzip", "text/plain", "x".repeat(4096), 206, {}],
  ] as const)(
    "compressResponse skips %s",
    async (_label, method, ae, contentType, body, status, extra) => {
      const res = await compressResponse(
        new Request("https://kabiro.example.com/api/test", {
          method,
          headers: { "accept-encoding": ae },
        }),
        new Response(method === "HEAD" ? null : body, {
          status,
          headers: { "content-type": contentType, ...extra },
        }),
      );
      expect(res.headers.get("content-encoding")).toBe(
        (extra as Record<string, string>)["content-encoding"] ?? null,
      );
      if (method !== "HEAD") expect(await res.text()).toBe(body);
    },
  );

  test("compressResponse flushes streaming responses incrementally without buffering", async () => {
    expect([
      negotiateEncoding("gzip, deflate"),
      isCompressibleContentType("application/problem+json"),
      isCompressibleContentType("text/event-stream; charset=utf-8"),
    ]).toEqual(["gzip", true, false]);

    let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
    const enc = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
        c.enqueue(enc.encode(`first:${"a".repeat(2048)}\n`));
      },
    });
    const res = await compressResponse(
      new Request("https://kabiro.example.com/_server/stream", {
        method: "POST",
        headers: { "accept-encoding": "gzip" },
      }),
      new Response(source, {
        headers: { "content-type": "text/plain", "x-server-function-format": "0" },
      }),
    );
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.has("content-length")).toBe(false);
    const reader = res.body?.getReader();
    const firstChunk = await reader?.read();
    expect(firstChunk?.done).toBe(false);
    expect((firstChunk?.value?.byteLength ?? 0) > 0).toBe(true);
    ctrl?.enqueue(enc.encode(`second:${"b".repeat(2048)}\n`));
    ctrl?.close();
    const chunks: Uint8Array[] = firstChunk?.value ? [firstChunk.value] : [];
    for (;;) {
      const next = await reader?.read();
      if (!next || next.done) break;
      chunks.push(next.value);
    }
    const wire = Buffer.concat(chunks);
    expect(wire.byteLength).toBeLessThan(512);
    expect(gunzipSync(wire).toString()).toBe(
      `first:${"a".repeat(2048)}\nsecond:${"b".repeat(2048)}\n`,
    );
  });
});
