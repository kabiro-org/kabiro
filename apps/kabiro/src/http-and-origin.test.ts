import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { DrizzleQueryError } from "drizzle-orm";
import { z } from "zod";
import { fixtureValue } from "../../../test/fixtures/value";
import { confirmAccessStopped } from "./access-stop";
import { apiUpload, protocolRequest } from "./api-client";
import { kabiroBuildDirectory } from "./build-directory";
import {
  CommandError,
  type CommandErrorReason,
  genericFailure,
  isUnreachable,
  plainErrorFor,
  plainErrorMessage,
  plainFailureMessage,
  unreachableMessage,
  untilReachable,
} from "./command-error";
import {
  describeFailure,
  type LogContext,
  logEvent,
  logFailure,
  redactSecrets,
  reportFailure,
} from "./failure-log";
import { readBoundedJSON, sameKabiroOrigin } from "./http";
import { serveKabiro } from "./http-listener";
import { kabiroRequestURL } from "./request-origin";
import { appRuntimeOrigin, isolatedRuntimeOrigin, runtimeAppOriginRoute } from "./runtime-origins";
import { createStaticAssets } from "./static-assets";
import { developerIDEOrigin } from "./workspace/developer-ide-origin";

const ID = "01994a7d-0000-7000-8000-000000000001";
const KABIRO_ORIGIN = "https://kabiro.example.com";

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

  test("plainErrorMessage maps transport, bookkeeping, passthrough, and provider failures", () => {
    for (const raw of [
      "Server function call failed with status 500",
      "TypeError: x is undefined",
      "a is not a function",
      "Cannot read properties of undefined (reading 'id')",
      "Request failed with 502",
    ])
      expect(plainErrorMessage(raw)).toBe(genericFailure);
    for (const raw of [
      "Release command identity was already used",
      "The implementation command identity was reused with different input",
      "This save command belongs to another document",
      "Policy command changed input",
      "Checks retry changed target",
      "This editing request identity has different input.",
      "Media identity changed its original content",
      "This action key already created a different Ticket.",
    ])
      expect(plainErrorMessage(raw)).toBe(reload);
    for (const raw of [
      "Build authority changed before dispatch",
      "Agent turn ownership expired before settlement",
      "Browser no longer owns this Build execution",
      "Monitoring diagnosis lost execution ownership",
    ])
      expect(plainErrorMessage(raw)).toBe(changed);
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
    expect(
      plainErrorMessage("Zero was unable to connect for 60 seconds and was disconnected"),
    ).toBe("Live updates paused. Your drafts are saved and we'll reconnect automatically.");
    expect(plainErrorMessage("This Runtime Attempt is not connected.")).toBe(
      "This workspace is not connected.",
    );
  });

  test("plainErrorMessage & plainFailureMessage handle transport, SQL, namespace, and provider codes", () => {
    for (const msg of ["Failed to fetch", "NetworkError when attempting to fetch resource."])
      expect(plainErrorMessage(msg)).toContain("could not reach the server");
    expect(plainErrorMessage("MCP tool namespace collision")).toContain("same name");
    const rawSql =
      'Failed query: select "owner_token" from "kabiro"."agent_turn" where "owner_token" = $1\nparams: private-lease-529,private-key';
    expect(plainErrorMessage(rawSql)).toBe(dbMsg);
    expect(plainFailureMessage(rawSql)).toBe(dbMsg);
    const rateRaw =
      "rate_limit_exceeded: Your requests to gpt-5.6-terra in swedencentral have exceeded token rate limit.";
    expect(plainFailureMessage(rateRaw)).toContain("limiting requests");
    expect(plainFailureMessage(rateRaw)).not.toContain("rate_limit_exceeded");
    expect(
      plainFailureMessage(
        "Kabiro Coding allowance paused subsequent inference. Existing code is retained; resume explicitly after reset or an allowance increase.",
      ),
    ).toBe(expectedByReason["coding-allowance"]);
    expect(plainFailureMessage("Build authority changed before dispatch")).toContain(
      "changed while this was running",
    );
  });

  test("untilReachable retries brief outages, surfaces other errors immediately, and gives up past timeout", async () => {
    let calls = 0;
    expect(
      await untilReachable(
        async () => {
          calls += 1;
          if (calls < 3) throw new Error(unreachableMessage);
          return "ok";
        },
        1_000,
        1,
      ),
    ).toBe("ok");
    expect(calls).toBe(3);

    let errCalls = 0;
    await expect(
      untilReachable(
        async () => {
          errCalls += 1;
          throw new Error("Name is already used.");
        },
        1_000,
        1,
      ),
    ).rejects.toThrow("Name is already used.");
    expect(errCalls).toBe(1);

    await expect(
      untilReachable(
        async () => {
          throw new Error(unreachableMessage);
        },
        20,
        5,
      ),
    ).rejects.toThrow(unreachableMessage);
  });

  test("CommandError construction, reasons, reachability, and plainErrorFor fallbacks", async () => {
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
    expect(withMeta.status).toBe(503);
    expect(withMeta.reason).toBe("provider-network");
    expect(withMeta.cause).toBe(inner);

    const unreachable = new CommandError("unavailable", "gateway timeout", {
      reason: "unreachable",
    });
    expect(isUnreachable(unreachable)).toBe(true);
    expect(
      isUnreachable(new CommandError("unavailable", "rate limit", { reason: "rate-limited" })),
    ).toBe(false);
    let calls = 0;
    expect(
      await untilReachable(
        async () => {
          calls += 1;
          if (calls < 2) throw unreachable;
          return "recovered";
        },
        1_000,
        1,
      ),
    ).toBe("recovered");
    expect(calls).toBe(2);

    for (const reason of Object.keys(expectedByReason) as CommandErrorReason[]) {
      const expected = expectedByReason[reason];
      const conflictingRaw =
        reason === "database-state"
          ? "Failed to fetch"
          : 'Failed query: select "secret" from "tokens"';
      const err = new CommandError("unavailable", conflictingRaw, { reason });
      expect(plainErrorFor(err)).toBe(expected);
      expect(plainErrorMessage(conflictingRaw, reason)).toBe(expected);
      expect(plainFailureMessage(conflictingRaw, reason)).toBe(expected);
    }

    const quoted =
      "Prerequisites must be delivered before implementation: Fix network error 429 overloaded";
    for (const [value, expected] of [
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
    ] as const) {
      expect(plainErrorFor(value)).toBe(expected);
    }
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
    ]) {
      expect(plainErrorFor(blank)).toBe(genericFailure);
    }
  });
});

describe("failure-log", () => {
  function withLogFormat(value: string | undefined, fn: () => void) {
    const previous = process.env["KABIRO_LOG_FORMAT"];
    if (value === undefined) delete process.env["KABIRO_LOG_FORMAT"];
    else process.env["KABIRO_LOG_FORMAT"] = value;
    try {
      fn();
    } finally {
      if (previous === undefined) delete process.env["KABIRO_LOG_FORMAT"];
      else process.env["KABIRO_LOG_FORMAT"] = previous;
    }
  }

  test("describeFailure and redactSecrets preserve causes/SQLSTATE while stripping credentials and headers", () => {
    const cause = new Error("upstream said no", {
      cause: new Error("GET https://u:hunter2@forge/x?kabiro-grant=abc123&ok=1"),
    });
    const text = describeFailure(cause);
    expect(text).toContain("upstream said no");
    expect(text).toContain("caused by Error");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("abc123");
    expect(text).toContain("ok=1");
    expect(describeFailure("Authorization: Bearer abcdefghijklmnopqrstuvwxyz")).not.toContain(
      "abcdefghij",
    );
    expect(describeFailure("x".repeat(5000)).length).toBeLessThan(2100);

    const dbErr = new DrizzleQueryError(
      'select "owner_token" from "kabiro"."agent_turn" where "owner_token" = $1',
      ["private-lease", "private-provider-key"],
      Object.assign(new Error("private-error-detail"), { code: "40P01" }),
    );
    const dbText = describeFailure(dbErr);
    expect(dbText).toContain("40P01");
    expect(dbText).toContain("at ");
    expect(dbText).not.toContain("private-");
    expect(dbText).not.toContain("owner_token");

    const plain = [
      "X-API-Key: sk-live-secret-999",
      "Cookie: __Host-session=sess-secret-123; theme=dark",
      "Set-Cookie: __Host-session=new-secret-456; Path=/; HttpOnly; Secure",
      "X-Request-Id: req-visible",
    ].join("\n");
    const redactedPlain = redactSecrets(plain);
    for (const secret of ["sk-live-secret-999", "sess-secret-123", "new-secret-456"])
      expect(redactedPlain).not.toContain(secret);
    for (const expected of [
      "X-API-Key: [redacted]",
      "Cookie: [redacted]",
      "Set-Cookie: [redacted]",
      "X-Request-Id: req-visible",
    ])
      expect(redactedPlain).toContain(expected);

    const redactedJson = redactSecrets(
      JSON.stringify({
        "x-api-key": "sk-json-secret",
        cookie: "sid=json-cookie-secret; note=it's",
        "set-cookie": ["sid=array-secret; HttpOnly", "csrf=array-csrf"],
        authorization: "Basic dXNlcjpwYXNz",
        requestId: "req-json-visible",
      }),
    );
    for (const secret of [
      "sk-json-secret",
      "json-cookie-secret",
      "array-secret",
      "array-csrf",
      "dXNlcjpwYXNz",
    ])
      expect(redactedJson).not.toContain(secret);
    expect(redactedJson).toContain('"requestId":"req-json-visible"');
  });

  test("logFailure, reportFailure, and logEvent format human-readable and redacted JSON logs", () => {
    const infoLog = spyOn(console, "info").mockImplementation(() => {});
    const warnLog = spyOn(console, "warn").mockImplementation(() => {});
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      withLogFormat(undefined, () => {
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
        logEvent("info", "workspace.resumed", { workspaceId: "ws-1", durationMs: 42 });
        logEvent("warn", "runtime.slow", { component: "runtime", attemptId: "att-7" });
        logEvent("error", "verification.failed", {
          changeId: "chg-8",
          cause: new Error("exit code 1"),
        });
      });

      expect(String(errorLog.mock.calls[0]?.[0])).toContain("release reconcile: Error: boom");
      const first = String(errorLog.mock.calls[1]?.[0]);
      expect(first).toStartWith("[kabiro] workspace resume ");
      for (const token of [
        "requestId=req-1",
        "attemptId=att-2",
        "changeId=chg-3",
        "workspaceId=ws-4",
        "projectId=proj-5",
        "userId=usr-6",
        'component="runtime controller"',
        ": Error: actor unreachable",
      ])
        expect(first).toContain(token);
      expect(first).not.toContain("actorId");
      expect(first).not.toContain("releaseId");
      expect(String(errorLog.mock.calls[2]?.[0])).toContain(
        "[kabiro] release sync projectId=proj-9 requestId=req-9: Error: sync timeout",
      );
      expect(String(infoLog.mock.calls[0]?.[0])).toBe(
        "[kabiro] workspace.resumed workspaceId=ws-1 durationMs=42",
      );
      expect(String(warnLog.mock.calls[0]?.[0])).toBe(
        "[kabiro] runtime.slow component=runtime attemptId=att-7",
      );
      expect(String(errorLog.mock.calls[3]?.[0])).toContain(
        "[kabiro] verification.failed changeId=chg-8: Error: exit code 1",
      );

      infoLog.mockClear();
      errorLog.mockClear();
      withLogFormat("json", () => {
        logEvent("info", "http.request GET /hook?token=event-secret-1", {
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

      const infoLine = String(infoLog.mock.calls[0]?.[0]);
      expect(infoLine).not.toContain("\n");
      for (const secret of [
        "event-secret-1",
        "path-secret-2",
        "hdr-secret-3",
        "cookie-secret-4",
        "direct-cookie-secret-5",
      ])
        expect(infoLine).not.toContain(secret);
      const parsedInfo = JSON.parse(infoLine) as Record<string, unknown>;
      expect(typeof parsedInfo["timestamp"]).toBe("string");
      expect(parsedInfo).toMatchObject({
        level: "info",
        event: "http.request GET /hook?token=[redacted]",
        requestId: "req-json-1",
        projectId: "proj-json-2",
        component: "gateway",
        durationMs: 18,
        path: "/callback?api_key=[redacted]&ok=1",
        headerPreview: "X-Api-Key: [redacted] Cookie: [redacted] Host: kabiro.local",
        cookie: "[redacted]",
      });
      expect(String(parsedInfo["longField"]).length).toBeLessThanOrEqual(257);
      expect(parsedInfo["cause"]).toBeUndefined();

      const errorLine = String(errorLog.mock.calls[0]?.[0]);
      expect(errorLine).not.toContain("\n");
      for (const secret of [
        "nested-cookie-secret-6",
        "nested-api-secret-7",
        "deep-cookie-secret-8",
        "deep-key-secret-9",
      ])
        expect(errorLine).not.toContain(secret);
      const parsedError = JSON.parse(errorLine) as Record<string, unknown>;
      expect(parsedError).toMatchObject({
        level: "error",
        event: "upstream call",
        requestId: "req-json-2",
        workspaceId: "ws-json-3",
        userId: "usr-json-4",
      });
      for (const fragment of [
        "outer failed with Set-Cookie: [redacted]",
        "inner failed with X-Api-Key: [redacted]",
        '"cookie":"[redacted]"',
        '"x-api-key":"[redacted]"',
      ])
        expect(String(parsedError["cause"])).toContain(fragment);
    } finally {
      infoLog.mockRestore();
      warnLog.mockRestore();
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
      body: ArrayBuffer | undefined;
      status = 0;
      responseText = "";
      upload: {
        onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void;
        onload?: () => void;
      } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      ontimeout?: () => void;
      constructor() {
        requests.push(this);
      }
      open(method: string, path: string) {
        this.method = method;
        this.path = path;
      }
      setRequestHeader(name: string, value: string) {
        this.headers[name] = value;
      }
      send(body: ArrayBuffer) {
        this.body = body;
      }
      complete(status: number, value: unknown) {
        this.status = status;
        this.responseText = JSON.stringify(value);
        this.onload?.();
      }
    }
    Object.defineProperty(globalThis, "XMLHttpRequest", {
      configurable: true,
      value: RequestFixture,
    });
    return {
      requests,
      restore() {
        if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
        else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
      },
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
        "Kabiro returned an unexpected response. Retry, or reload Kabiro if this continues.",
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

    const blockedFetch = spyOn(globalThis, "fetch").mockRejectedValue(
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
      expect(blockedFetch).not.toHaveBeenCalled();
    } finally {
      blockedFetch.mockRestore();
    }
  });

  test("apiUpload reports measured progress, preserves server errors, and requires explicit recovery on lost/malformed outcomes", async () => {
    const fixture = uploadFixture();
    const schema = z.object({ id: z.string() });
    try {
      const progress: number[][] = [];
      let transferred = false;
      let settled = false;
      const body = new ArrayBuffer(4);
      const promise = apiUpload(schema, "/api/attachments/owned", {
        body,
        mediaType: "text/plain",
        onProgress: (loaded, total) => progress.push([loaded, total]),
        onTransferred: () => {
          transferred = true;
        },
      }).then((value) => {
        settled = true;
        return value;
      });
      const req = fixtureValue(fixture.requests[0], "fixture.requests[0]");
      expect({ method: req.method, path: req.path, headers: req.headers, body: req.body }).toEqual({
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
      expect(transferred).toBe(true);
      expect(settled).toBe(false);
      req.complete(200, { id: "owned" });
      await expect(promise).resolves.toEqual({ id: "owned" });

      const conflict = apiUpload(schema, "/api/attachments/owned", {
        body: new ArrayBuffer(0),
        mediaType: "text/plain",
        onProgress() {},
        onTransferred() {},
      });
      fixtureValue(fixture.requests[1], "fixture.requests[1]").complete(409, {
        error: "Upload identity changed",
      });
      await expect(conflict).rejects.toMatchObject({
        status: 409,
        message: "This request no longer matches what was saved. Reload and try again.",
      });

      for (const outcome of ["network", "invalid"] as const) {
        const reqPromise = apiUpload(schema, "/api/attachments/owned", {
          body: new ArrayBuffer(0),
          mediaType: "text/plain",
          onProgress() {},
          onTransferred() {},
        });
        const current = fixtureValue(fixture.requests.at(-1), "fixture.requests.at(-1)");
        if (outcome === "network") current.onerror?.();
        else current.complete(200, {});
        await expect(reqPromise).rejects.toThrow(
          outcome === "network"
            ? "Upload confirmation was lost. Retry the same file request."
            : "Kabiro returned an unexpected response.",
        );
      }
      expect(fixture.requests).toHaveLength(4);
    } finally {
      fixture.restore();
    }
  });
});

describe("static-assets and build-directory", () => {
  test("built assets negotiate compression, ETags, artwork caching, and Start shell fallback without exposing private/missing paths", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "kabiro-static-"));
    try {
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
      expect(br.headers.get("content-encoding")).toBe("br");
      expect(br.headers.get("content-type")).toContain("javascript");
      expect(br.headers.get("cache-control")).toContain("immutable");
      expect(br.headers.get("vary")).toBe("Accept-Encoding");
      expect(brotliDecompressSync(await br.arrayBuffer()).toString()).toBe(code);

      const gzip = await get(asset, { "accept-encoding": "br;q=0, gzip;q=1" });
      expect(gzip.headers.get("content-encoding")).toBe("gzip");
      expect(gunzipSync(await gzip.arrayBuffer()).toString()).toBe(code);

      const plain = await get(asset, { "accept-encoding": "br;q=0, gzip;q=0" });
      expect(plain.headers.has("content-encoding")).toBe(false);
      expect(await plain.text()).toBe(code);
      expect(
        (
          await get(asset, {
            "if-none-match": fixtureValue(plain.headers.get("etag"), "etag"),
          })
        ).status,
      ).toBe(304);
      expect((await get(asset, undefined, "HEAD")).body).toBeNull();
      expect((await get(asset, undefined, "POST")).status).toBe(405);
      expect((await get(asset, { "accept-encoding": "*;q=0" })).status).toBe(406);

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
        expect(await res.text()).toBe("Start document");
        expect(res.headers.get("cache-control")).toBe("no-store");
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
      ]) {
        expect((await get(path, { accept: "text/html" })).status).toBe(404);
      }
      expect(fallbackPaths).toHaveLength(4);
      expect((await get("projects/owned", undefined, "POST")).status).toBe(405);
      expect((await get("projects/owned")).status).toBe(404);
      expect((await get("", undefined, "HEAD")).body).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("kabiroBuildDirectory keeps packaged default and explicit owned artifacts separate", () => {
    expect(kabiroBuildDirectory("")).toBe(new URL("../dist", import.meta.url).pathname);
    expect(kabiroBuildDirectory("/owned/proof/build")).toBe("/owned/proof/build");
    expect(kabiroBuildDirectory("/owned/proof/build")).not.toBe(kabiroBuildDirectory(""));
  });
});

describe("access-stop", () => {
  test("waits for confirmed Stop, fails fast on failed/rejected Stop, and respects abort", async () => {
    const calls: string[] = [];
    const states = ["stop-intended", "stopped"];
    await confirmAccessStopped(
      new AbortController().signal,
      {
        stop: async () => void calls.push("stop"),
        read: async () => {
          const state = states.shift();
          if (!state) throw new Error("Unexpected observation");
          calls.push(state);
          return { state };
        },
        wait: async () => void calls.push("wait"),
      },
      "Editor Stop was not confirmed.",
    );
    expect(calls).toEqual(["stop", "stop-intended", "wait", "stopped"]);

    await expect(
      confirmAccessStopped(
        new AbortController().signal,
        {
          stop: async () => {},
          read: async () => ({ state: "failed" }),
          wait: async () => {
            throw new Error("A failed Stop must not be polled again");
          },
        },
        "Editor Stop was not confirmed.",
      ),
    ).rejects.toThrow("Editor Stop was not confirmed.");

    await expect(
      confirmAccessStopped(
        new AbortController().signal,
        {
          stop: async () => {
            throw new Error("Stop rejected");
          },
          read: async () => {
            throw new Error("Must not observe a rejected Stop");
          },
          wait: async () => {},
        },
        "Editor Stop was not confirmed.",
      ),
    ).rejects.toThrow("Stop rejected");

    const entered = Promise.withResolvers<void>();
    const result = Promise.withResolvers<{ state: string }>();
    const cancel = new AbortController();
    const recovery = confirmAccessStopped(
      cancel.signal,
      {
        stop: async () => {},
        read: async () => {
          entered.resolve();
          return result.promise;
        },
        wait: async () => {},
      },
      "Editor Stop was not confirmed.",
    );
    await entered.promise;
    cancel.abort(new Error("Editor selection changed"));
    result.resolve({ state: "stopped" });
    await expect(recovery).rejects.toThrow("Editor selection changed");
  });
});

describe("request-origin, runtime-origins, http, and http-listener", () => {
  const baseEnv = process.env["KABIRO_BASE_URL"];
  afterEach(() => {
    if (baseEnv === undefined) delete process.env["KABIRO_BASE_URL"];
    else process.env["KABIRO_BASE_URL"] = baseEnv;
  });

  test("kabiroRequestURL preserves configured public origins without trusting forwarded headers", () => {
    for (const publicOrigin of [
      KABIRO_ORIGIN,
      appRuntimeOrigin(KABIRO_ORIGIN, ID, "app"),
      developerIDEOrigin(KABIRO_ORIGIN, ID, 1),
    ]) {
      const incoming = new URL("/runtime/path?version=1", publicOrigin);
      incoming.protocol = "http:";
      const req = new Request(incoming, {
        headers: { "x-forwarded-proto": "http", "x-forwarded-host": "other.example" },
      });
      expect(kabiroRequestURL(req, KABIRO_ORIGIN).href).toBe(
        `${publicOrigin}/runtime/path?version=1`,
      );
    }

    for (const incoming of [
      "http://kabiro-internal.kabiro.svc:3000/path",
      "http://unrelated.example/path",
      "http://kabiro.example.com.unrelated.example/path",
      "http://one.two.runtime.kabiro.example.com/path",
      "http://kabiro.example.com:8443/path",
      "http://one.runtime.kabiro.example.com:8443/path",
    ]) {
      const req = new Request(incoming, {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "kabiro.example.com",
          forwarded: "proto=https;host=kabiro.example.com",
        },
      });
      expect(kabiroRequestURL(req, KABIRO_ORIGIN).href).toBe(incoming);
    }

    const local = new Request("http://127.0.0.1:58000/path", {
      headers: { "x-forwarded-proto": "https" },
    });
    expect(kabiroRequestURL(local, "http://127.0.0.1:58000").href).toBe(local.url);
    expect(kabiroRequestURL(local).href).toBe(local.url);

    for (const publicKabiro of ["https://kabiro.example.com:8443", "https://127.0.0.1:58000"]) {
      const publicEditor = developerIDEOrigin(publicKabiro, ID, 1);
      const incoming = new URL("/editor/route", publicEditor);
      incoming.protocol = "http:";
      expect(kabiroRequestURL(new Request(incoming), publicKabiro).href).toBe(
        `${publicEditor}/editor/route`,
      );
      incoming.port = "58001";
      expect(kabiroRequestURL(new Request(incoming), publicKabiro).href).toBe(incoming.href);
    }
  });

  test("runtime origins obey single-label DNS bounds, loopback isolation, and route parsing", () => {
    expect(appRuntimeOrigin(KABIRO_ORIGIN, ID, "app")).toBe(
      "https://01994a7d000070008000000000000001-app.runtime.kabiro.example.com",
    );
    expect(developerIDEOrigin(KABIRO_ORIGIN, ID, 1)).toBe(
      "https://01994a7d000070008000000000000001-1-s443-editor.runtime.kabiro.example.com",
    );
    for (const value of [
      appRuntimeOrigin(KABIRO_ORIGIN, ID, "app"),
      developerIDEOrigin(KABIRO_ORIGIN, ID, Number.MAX_SAFE_INTEGER),
    ]) {
      const hostname = new URL(value).hostname;
      expect(hostname.endsWith(".runtime.kabiro.example.com")).toBe(true);
      expect(hostname.slice(0, -".runtime.kabiro.example.com".length)).not.toContain(".");
      expect(hostname.split(".")[0]?.length).toBeLessThanOrEqual(63);
    }

    expect(appRuntimeOrigin("http://127.0.0.1:58000", ID, "app")).toBe(
      "http://01994a7d000070008000000000000001-app.runtime.localhost:58000",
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
      expect(runtimeAppOriginRoute(kabiro, otherPort)).toBeUndefined();
      const foreign = new URL(url);
      foreign.hostname += ".foreign.example";
      expect(runtimeAppOriginRoute(kabiro, foreign)).toBeUndefined();
    }
    expect(appRuntimeOrigin(kabiro, ID, "app-forms-api")).not.toBe(
      appRuntimeOrigin(kabiro, ID, "app-forms-admin"),
    );
    expect(() => appRuntimeOrigin(kabiro, ID, "app-other.example")).toThrow();
    expect(() => appRuntimeOrigin(kabiro, "not-an-attempt", "app")).toThrow();
  });

  test("sameKabiroOrigin accepts only exact origin and rejects malformed values without throwing", () => {
    process.env["KABIRO_BASE_URL"] = "https://kabiro.example.com/";
    const req = (origin?: string) =>
      new Request("https://kabiro.example.com/x", origin ? { headers: { origin } } : {});
    expect(sameKabiroOrigin(req(KABIRO_ORIGIN))).toBe(true);
    expect(sameKabiroOrigin(req("https://evil.example.com"))).toBe(false);
    expect(sameKabiroOrigin(req("null"))).toBe(false);
    expect(sameKabiroOrigin(req())).toBe(false);
    expect(
      sameKabiroOrigin(req("https://injected.example.com"), "https://injected.example.com"),
    ).toBe(true);
    expect(sameKabiroOrigin(req(KABIRO_ORIGIN), "https://injected.example.com")).toBe(false);
  });

  test.each([
    {
      name: "parses valid bounded JSON",
      body: JSON.stringify({ hello: "world" }),
      maxBytes: 64,
      expected: { ok: true, value: { hello: "world" } },
    },
    {
      name: "rejects payloads exceeding maxBytes with 413",
      body: JSON.stringify({ pad: "x".repeat(100) }),
      maxBytes: 32,
      expected: { ok: false, status: 413, error: "Request body is too large." },
    },
    {
      name: "rejects malformed JSON with 400",
      body: "{not-json",
      maxBytes: 64,
      expected: { ok: false, status: 400, error: "Invalid JSON request body." },
    },
    {
      name: "rejects missing body with 400",
      body: undefined,
      maxBytes: 64,
      expected: { ok: false, status: 400, error: "Request body is required." },
    },
  ])("readBoundedJSON $name", async ({ body, maxBytes, expected }) => {
    const req = new Request(
      "https://kabiro.example.com/api",
      body === undefined ? { method: "POST" } : { method: "POST", body },
    );
    expect(await readBoundedJSON(req, { maxBytes })).toEqual(expected);
  });

  test.each(["127.0.0.1", "0.0.0.0"])(
    "serveKabiro(%s) serves local runtime origins over IPv4 and IPv6 loopback",
    async (hostname) => {
      const listeners = serveKabiro(hostname, {
        port: 0,
        fetch: (request) => new Response(new URL(request.url).pathname),
      });
      try {
        const port = listeners[0]?.port;
        if (port === undefined) throw new Error("Missing Kabiro TCP listener");
        expect(await (await fetch(`http://127.0.0.1:${port}/runtime`)).text()).toBe("/runtime");
        expect(await (await fetch(`http://[::1]:${port}/runtime`)).text()).toBe("/runtime");
        expect(listeners.map((listener) => listener.hostname)).toEqual([hostname, "::1"]);
      } finally {
        await Promise.all(listeners.map((listener) => listener.stop(true)));
      }
    },
  );
});
