import { describe, expect, test } from "bun:test";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import type { ServerWebSocket } from "bun";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { appRequestFailureResponse } from "./app-request-failure";
import type { RuntimeAttempt } from "./contracts";
import { createRuntimeDemand, runtimeDocumentRequest } from "./demand";
import { previewBridgeResponse, scopeRuntimeEmbedding } from "./embedding";
import { RuntimeHub, type RuntimeSocketData } from "./hub";
import { previewAttachmentFailure } from "./preview-attachment-failure";
import {
  retryableMainPreview,
  runtimeReconnecting,
  runtimeStateLabel,
  runtimeWorkspaceURL,
} from "./runtime-workspace-state";
import { runtimeAppOrigins, runtimePublicKabiroOrigin } from "./substrate-template";

const R = (url: string, init?: RequestInit) => new Request(url, init);

describe("runtime workspace state, demand, and origins", () => {
  const pid = "project-1";
  const ready: RuntimeAttempt = {
    id: "attempt-1",
    projectId: pid,
    workspaceId: "workspace-1",
    workspaceKind: "personal",
    runtimeKind: "personal",
    state: "ready",
  };
  const ide: WorkspaceTab = {
    id: "ide:workspace-1",
    view: "ide",
    label: "IDE",
    attemptID: ready.id,
  };
  const preview: WorkspaceTab = {
    ...ide,
    id: "preview:workspace-1:web",
    view: "preview",
    appChannel: "web",
  };
  const url = runtimeWorkspaceURL;

  test("retryableMainPreview, runtimeWorkspaceURL, and runtimeStateLabel enforce scope and state", () => {
    const st = { ...ready, runtimeKind: "staging" as const, currentStaging: true };
    expect([
      retryableMainPreview({ ...st, state: "failed" }, pid),
      retryableMainPreview({ ...st, state: "stopped" }, pid),
    ]).toEqual([true, true]);
    for (const s of "starting paused ready".split(" "))
      expect(retryableMainPreview({ ...st, state: s }, pid)).toBe(false);
    expect([
      retryableMainPreview({ ...st, state: "failed" }, "other-project"),
      retryableMainPreview({ ...st, currentStaging: false, state: "failed" }, pid),
      retryableMainPreview({ ...ready, state: "failed" }, pid),
      retryableMainPreview(undefined, pid),
    ]).toEqual([false, false, false, false]);

    const pURL = "/api/runtime-access?embed=1&path=%2Fruntime%2Fattempt-1%2Fpreview%2Fweb%2F";
    const apps = [
      {
        attemptID: ready.id,
        projectID: pid,
        channel: "web",
        label: "Developer · Web",
        state: "ready",
      },
    ];
    const staged = { ...ready, runtimeKind: "staging" as const, workspaceId: undefined };
    const stagedApps = [
      {
        attemptID: staged.id,
        projectID: pid,
        channel: "app-forms",
        label: "Staging · Forms",
        state: "starting",
      },
    ];
    const formsTab = { ...preview, appChannel: "app-forms" };
    const paused = { ...ready, state: "paused" };
    const reconn = { ...ready, state: "starting", failure: "child connector reconnecting" };
    const stTab: WorkspaceTab = { ...ide, view: "preview", id: "preview:staging" };
    const stURL = "/api/runtime-access?embed=1&path=%2Fruntime%2Fattempt-1%2Fapp%2F";

    expect(url(preview, pid, [], undefined, apps)).toBe(pURL);
    expect(url(formsTab, pid, [staged], undefined, stagedApps)).toContain("app-forms");
    expect(url(preview, pid, [ready])).toBe(pURL);
    const pausedURL = url(preview, pid, [paused]);
    expect(pausedURL).toBeDefined();
    expect(url(preview, pid, [paused], pausedURL, [], false)).toBe(pausedURL);
    expect(url(preview, pid, [reconn], pURL)).toBe(pURL);
    expect(url(stTab, pid, [{ ...ready, runtimeKind: "staging" }])).toBe(stURL);
    expect(
      url(stTab, pid, [{ ...ready, runtimeKind: "staging" }], undefined, [], false, true),
    ).toBe(stURL);
    expect(
      url(
        formsTab,
        pid,
        [staged],
        undefined,
        stagedApps.map((app) => ({ ...app, state: "ready" })),
        false,
        true,
      ),
    ).toContain("app-forms");
    expect(
      url(
        stTab,
        pid,
        [{ ...ready, runtimeKind: "staging", state: "paused" }],
        undefined,
        [],
        false,
        true,
      ),
    ).toBeUndefined();
    expect(url(preview, pid, [ready], undefined, apps, false, true)).toBeUndefined();
    const pReconn = {
      ...ready,
      runtimeKind: "staging" as const,
      state: "starting",
      failure: "parent connector reconnecting",
    };
    expect(url(stTab, pid, [pReconn], stURL)).toBe(stURL);

    const denied: Array<Parameters<typeof url>> = [
      [ide, pid, [], undefined, apps],
      [preview, "other-project", [], undefined, apps],
      [{ ...preview, appChannel: "app-admin" }, pid, [], undefined, apps],
      [preview, pid, [], undefined, []],
      [formsTab, pid, [{ ...staged, state: "starting" }], undefined, stagedApps],
      [formsTab, pid, [], undefined, stagedApps],
      [ide, pid, [ready]],
      [ide, pid, [{ ...ready, runtimeKind: "ticket" }]],
      [preview, pid, [{ ...ready, id: "replacement" }]],
      [preview, "project-2", [ready]],
      [{ id: ide.id, view: "ide", label: "IDE" }, pid, [ready]],
      [preview, pid, [paused], undefined, [], false],
      [preview, pid, [ready], undefined, [], false],
      [preview, pid, [{ ...paused, state: "failed" }]],
      [preview, pid, [reconn]],
      [preview, pid, [{ ...ready, state: "starting" }], pURL],
      [preview, "other-project", [reconn], pURL],
      [preview, pid, [{ ...reconn, id: "replacement" }], pURL],
      [preview, pid, [{ ...reconn, state: "stopped" }], pURL],
      [stTab, pid, [ready]],
      [{ ...ide, view: "ticket" }, pid, [ready]],
      [preview, pid, [{ ...ready, workspaceId: undefined }]],
      ...["pending", "starting", "failed", "stopped", "cancelled"].map(
        (s): Parameters<typeof url> => [preview, pid, [{ ...ready, state: s }]],
      ),
      ...(["staging", "verification"] as const).flatMap(
        (k): Array<Parameters<typeof url>> => [
          [ide, pid, [{ ...ready, runtimeKind: k }]],
          [preview, pid, [{ ...ready, runtimeKind: k }]],
        ],
      ),
    ];
    for (const args of denied) expect(url(...args)).toBeUndefined();

    for (const [state, label] of [
      ["ready", "Running"],
      ["starting", "Starting"],
      ["paused", "Paused"],
      [undefined, "Preparing"],
      ["quarantined", "Quarantined"],
    ] as const)
      expect(runtimeStateLabel(state)).toBe(label);
  });

  test("createRuntimeDemand handles navigation, fast-path, single resume, terminal states, and idle fallback", async () => {
    expect([
      runtimeDocumentRequest(R("https://app/events")),
      runtimeDocumentRequest(R("https://app/", { headers: { "sec-fetch-mode": "navigate" } })),
      runtimeDocumentRequest(
        R("https://app/", { method: "POST", headers: { "sec-fetch-mode": "navigate" } }),
      ),
    ]).toEqual([false, true, false]);

    let state = "paused",
      resumes = 0,
      time = 0,
      uses = 0;
    const d1 = createRuntimeDemand(
      {
        get: async () => ({ state, failure: null }),
        async resumeForApp(attemptID, userID) {
          expect([attemptID, userID]).toEqual(["original", "authorized-viewer"]);
          resumes++;
          state = "starting";
        },
      },
      {
        use: () => {
          uses++;
          return true;
        },
      },
      async (ms) => {
        time += ms;
        state = "ready";
      },
      () => time,
    );
    expect([await d1("original", "authorized-viewer"), resumes, uses]).toEqual([true, 1, 1]);

    for (const init of ["stopped", "failed", "paused"]) {
      let s = init,
        r = 0;
      const d = createRuntimeDemand(
        {
          get: async () => ({ state: s, failure: s === "failed" ? "Retained failure" : null }),
          resumeForApp: async () => {
            r++;
            s = "failed";
          },
        },
        { use: () => false },
      );
      expect([await d("original", "viewer"), r]).toEqual([false, init === "paused" ? 1 : 0]);
    }

    let gets = 0,
      fastUses = 0;
    const dFast = createRuntimeDemand(
      {
        get: async () => {
          gets++;
          return { state: "ready", failure: null };
        },
        resumeForApp: async () => {
          throw new Error("must not resume");
        },
      },
      {
        ready: () => true,
        use: () => {
          fastUses++;
          return true;
        },
      },
    );
    expect([await dFast("original", "viewer"), gets, fastUses]).toEqual([true, 0, 1]);

    let fbState = "paused",
      fbReady = true,
      idleClaimed = true,
      fbTime = 0;
    const waits: number[] = [];
    const dFb = createRuntimeDemand(
      {
        get: async () => ({ state: fbState, failure: null }),
        resumeForApp: async () => {
          fbReady = false;
          idleClaimed = false;
          fbState = "starting";
        },
      },
      {
        ready: () => fbReady,
        use: () => !idleClaimed,
        async waitForUpdate(_id, ms) {
          waits.push(ms);
          fbTime += ms;
          if (waits.length === 2) {
            fbReady = true;
            fbState = "ready";
          }
        },
      },
      undefined,
      () => fbTime,
    );
    expect([await dFb("original", "viewer"), waits]).toEqual([true, [250, 500]]);
  });

  test("runtimeAppOrigins binds ports to browser origins and rejects non-origin declarations", () => {
    const attemptID = "01234567-89ab-5def-8123-456789abcdef";
    const contract = {
      version: 1 as const,
      primaryApp: "web",
      apps: [
        { id: "web", label: "Website", command: ["node", "web.js"], port: 4321, healthPath: "/" },
        {
          id: "forms-admin",
          label: "Editor",
          command: ["node", "admin.js"],
          port: 3002,
          healthPath: "/",
        },
      ],
    };
    for (const o of ["http://127.0.0.1:58510", "https://kabiro.example"])
      expect(runtimeAppOrigins(o, attemptID, contract)).toEqual({
        "4321": appRuntimeOrigin(o, attemptID, "app"),
        "3002": appRuntimeOrigin(o, attemptID, "app-forms-admin"),
      });
    expect([
      runtimeAppOrigins(null, attemptID, contract),
      runtimePublicKabiroOrigin(undefined),
    ]).toEqual([undefined, null]);
    const bad =
      "file:///tmp/kabiro https://kabiro.example/path https://actor:secret@kabiro.example https://kabiro.example?token=owned https://kabiro.example#fragment not-an-origin".split(
        " ",
      );
    for (const o of bad) expect(() => runtimePublicKabiroOrigin(o)).toThrow();
  });
});

describe("App request failures, preview attachment failures, and embedding CSP", () => {
  const id = crypto.randomUUID();
  const failRes = appRequestFailureResponse;
  const embed = scopeRuntimeEmbedding;

  test.each([
    ["Runtime request timed out", 504, "App response timed out"],
    ["channel request failed", 503, "App could not be reached"],
  ] as const)("appRequestFailureResponse translates %s", async (msg, status, readText) => {
    const err = new Error(msg);
    for (const ch of ["app", "preview/app", "preview/app-admin"]) {
      const u = `http://app.test/runtime/${id}/${ch}/api/support-requests`;
      const read = failRes(R(u), err);
      expect([read?.status, read?.headers.get("cache-control")]).toEqual([status, "no-store"]);
      expect((await read?.json())?.error).toContain(readText);
      const write = failRes(R(u, { method: "POST", body: "{}" }), err);
      expect([write?.status, write?.headers.get("cache-control")]).toEqual([status, "no-store"]);
      const wErr = (await write?.json())?.error;
      expect(wErr).toContain("did not confirm whether this change finished");
      if (status === 504) expect(wErr).toContain("before submitting it again");
    }
    expect([
      failRes(
        R(`http://app.test/runtime/${id}/preview/app/api/x`),
        new Error("private runtime diagnostic"),
      ),
      failRes(R(`http://app.test/runtime/${id}/ide/api/file`), err),
      failRes(R(`http://app.test/api/projects/${id}/conversation`), err),
    ]).toEqual([undefined, undefined, undefined]);

    const hub = new RuntimeHub(async () => {});
    const frames: Array<{ type: string; streamId?: string }> = [];
    const sock = {
      data: { kind: "connector", role: "child", attemptID: "attempt", generation: 1 },
      close() {},
      send: (v: string) => {
        frames.push(JSON.parse(v));
        return 1;
      },
    } as unknown as ServerWebSocket<RuntimeSocketData>;
    const req = R(`http://app.test/runtime/${id}/preview/app/api/support-requests`, {
      method: "POST",
      body: "{}",
    });
    try {
      hub.open(sock);
      const p = hub
        .request("attempt", "app", req, "/api/support-requests")
        .catch((c) => failRes(req, c));
      await Bun.sleep(0);
      const fr = fixtureValue(
        frames.find((v) => v.type === "http-request"),
        "frame",
      );
      hub.message(
        sock,
        JSON.stringify({ type: "stream-error", streamId: fr.streamId, error: msg }),
      );
      const res = await p;
      expect(res?.status).toBe(status);
      expect((await res?.json())?.error).toContain("whether this change finished");
      expect(frames.filter((v) => v.type === "http-request")).toHaveLength(1);
      if (status === 503) expect(frames.at(-1)?.type).toBe("stream-close");
    } finally {
      hub.revoke("attempt");
    }
  });

  test("previewAttachmentFailure classifies retryable 503 vs non-retryable and preserves passthroughs", async () => {
    const origin = "https://kabiro.example";
    const path = "/runtime/01994a7d-0000-7000-8000-000000000001/preview/app/";
    const nav = () => R(`${origin}${path}`, { headers: { "sec-fetch-mode": "navigate" } });
    const r503 = previewAttachmentFailure(
      nav(),
      origin,
      Response.json({ error: "private runtime diagnostics" }, { status: 503 }),
    );
    expect([r503.status, r503.headers.get("cache-control")]).toEqual([503, "private, no-store"]);
    expect(r503.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    expect(r503.headers.get("content-security-policy")).toContain(
      `frame-ancestors 'self' ${origin}`,
    );
    const body = await r503.text();
    expect(body).toContain("kabiro-preview-document-failed");
    expect(body).toContain('"retryable":true');
    expect(body).not.toContain("private runtime diagnostics");

    for (const s of [400, 401, 403, 404, 409, 422, 500])
      expect(
        await previewAttachmentFailure(
          nav(),
          origin,
          Response.json({ error: "private" }, { status: s }),
        ).text(),
      ).toContain('"retryable":false');
    for (const [pathname, method, isNav, status] of [
      [path, "GET", false, 500],
      ["/api/project", "GET", true, 500],
      [path.replace("/preview/app/", "/ide/"), "GET", true, 500],
      [path, "POST", true, 500],
      [path, "GET", true, 200],
    ] as const) {
      const r = R(`${origin}${pathname}`, {
        method,
        ...(isNav ? { headers: { "sec-fetch-mode": "navigate" } } : {}),
      });
      const orig = Response.json({ retained: true }, { status });
      expect(previewAttachmentFailure(r, origin, orig)).toBe(orig);
    }
  });

  test("scopeRuntimeEmbedding rewrites CSP frame-ancestors, injects bridge across encodings, and strips XFO", async () => {
    const r1 = embed(
      new Response("starter", {
        headers: {
          "content-security-policy":
            "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'self'",
          "x-content-type-options": "nosniff",
        },
      }),
      "http://127.0.0.1:3000",
    );
    expect([
      r1.headers.get("content-security-policy"),
      r1.headers.get("x-content-type-options"),
      await r1.text(),
    ]).toEqual([
      "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'self' http://127.0.0.1:3000",
      "nosniff",
      "starter",
    ]);

    const bridge = `/runtime/${crypto.randomUUID()}/app/__kabiro/review-bridge.js`;
    const r2 = embed(
      new Response("<html><body><button>Keep App behavior</button></body></html>", {
        headers: {
          "content-type": "text/html",
          "content-security-policy": "default-src 'none'; script-src 'nonce-app'",
          "content-length": "20",
        },
      }),
      "https://kabiro.example",
      bridge,
    );
    expect(r2.headers.get("content-security-policy")).toContain("script-src 'nonce-app'");
    expect(r2.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    expect(r2.headers.get("content-length")).toBeNull();
    expect(await r2.text()).toEndWith(`</body></html><script defer src="${bridge}"></script>`);
    expect(() =>
      embed(
        new Response("<body>", { headers: { "content-type": "text/html" } }),
        "https://kabiro.example",
        "/arbitrary/script.js",
      ),
    ).toThrow();

    for (const enc of ["gzip", "br"] as const) {
      const html = "<!doctype html><title>Implicit body</title><button>Working App</button>";
      const rc = embed(
        new Response(enc === "gzip" ? gzipSync(html) : brotliCompressSync(html), {
          headers: { "content-type": "text/html", "content-encoding": enc },
        }),
        "https://kabiro.example",
        bridge,
      );
      expect(rc.headers.get("content-encoding")).toBeNull();
      const text = await rc.text();
      expect(text).toContain("<button>Working App</button>");
      expect(text).toContain(`<script defer src="${bridge}"></script>`);

      // Re-compresses transformed HTML when client Accept-Encoding supports gzip/br
      const recompressed = embed(
        new Response(enc === "gzip" ? gzipSync(html) : brotliCompressSync(html), {
          headers: { "content-type": "text/html", "content-encoding": enc },
        }),
        "https://kabiro.example",
        bridge,
        R("https://app.example/", { headers: { "accept-encoding": enc } }),
      );
      expect(recompressed.headers.get("content-encoding")).toBe(enc);
      expect(recompressed.headers.get("vary")).toContain("Accept-Encoding");
      const raw = Buffer.from(await recompressed.arrayBuffer());
      const decoded = (enc === "gzip" ? gunzipSync(raw) : brotliDecompressSync(raw)).toString(
        "utf8",
      );
      expect(decoded).toContain("<button>Working App</button>");
      expect(decoded).toContain(`<script defer src="${bridge}"></script>`);
    }

    // previewBridgeResponse caches public max-age=86400 and compresses per Accept-Encoding
    const plainBridge = previewBridgeResponse("https://kabiro.example");
    expect(plainBridge.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(plainBridge.headers.get("content-encoding")).toBeNull();
    const plainText = await plainBridge.text();
    for (const enc of ["br", "gzip"] as const) {
      const compBridge = previewBridgeResponse(
        "https://kabiro.example",
        R("https://app.example/__kabiro/review-bridge.js", {
          headers: { "accept-encoding": enc === "br" ? "gzip, br" : "gzip" },
        }),
      );
      expect(compBridge.headers.get("cache-control")).toBe("public, max-age=86400");
      expect(compBridge.headers.get("vary")).toBe("Accept-Encoding");
      expect(compBridge.headers.get("content-encoding")).toBe(enc);
      const raw = Buffer.from(await compBridge.arrayBuffer());
      const decoded = (enc === "br" ? brotliDecompressSync(raw) : gunzipSync(raw)).toString("utf8");
      expect(decoded).toBe(plainText);
    }

    const r304 = embed(
      new Response(null, { status: 304, headers: { "x-frame-options": "DENY", etag: "original" } }),
      "https://kabiro.example",
    );
    expect([
      r304.status,
      r304.headers.get("etag"),
      r304.headers.get("x-frame-options"),
      r304.headers.get("content-security-policy"),
    ]).toEqual([304, "original", null, "frame-ancestors 'self' https://kabiro.example"]);
    expect(() => embed(new Response(), "https://kabiro.example/other")).toThrow();
    expect(() => embed(new Response(), "file:///tmp/kabiro")).toThrow();

    const coalesced = embed(
      new Response(null, {
        headers: {
          "content-security-policy":
            "default-src 'none'; frame-ancestors 'none', script-src 'nonce-test'; FRAME-ANCESTORS https://other.example",
        },
      }),
      "https://kabiro.example",
    );
    expect(coalesced.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'self' https://kabiro.example, script-src 'nonce-test'; frame-ancestors 'self' https://kabiro.example",
    );

    const ro1 = embed(
      new Response("app", {
        headers: {
          "content-security-policy-report-only":
            "default-src 'self'; frame-ancestors 'self' http://localhost:3002; report-uri /csp",
        },
      }),
      "http://127.0.0.1:3000",
    );
    const ro2 = embed(
      new Response("app", {
        headers: { "content-security-policy-report-only": "default-src 'self'" },
      }),
      "http://127.0.0.1:3000",
    );
    expect([
      ro1.headers.get("content-security-policy-report-only"),
      ro2.headers.get("content-security-policy-report-only"),
    ]).toEqual([
      "default-src 'self'; frame-ancestors 'self' http://127.0.0.1:3000; report-uri /csp",
      "default-src 'self'",
    ]);
  });
});

describe("runtimeReconnecting", () => {
  const baseAttempt: RuntimeAttempt = {
    id: "attempt-1",
    projectId: "project-1",
    workspaceId: "workspace-1",
    workspaceKind: "personal",
    runtimeKind: "personal",
    state: "ready",
  };
  const previewTab: WorkspaceTab = {
    id: "preview:workspace-1:web",
    view: "preview",
    label: "Web",
    attemptID: baseAttempt.id,
    appChannel: "web",
  };

  test.each([
    ["undefined attempt", undefined, false],
    ["starting without failure", { ...baseAttempt, state: "starting" }, false],
    [
      "starting with parent connector reconnecting",
      { ...baseAttempt, state: "starting", failure: "parent connector reconnecting" },
      true,
    ],
    [
      "starting with child connector reconnecting",
      { ...baseAttempt, state: "starting", failure: "child connector reconnecting" },
      true,
    ],
    [
      "starting with Waiting for runtime connectors",
      { ...baseAttempt, state: "starting", failure: "Waiting for runtime connectors" },
      true,
    ],
    [
      "ready with Waiting for runtime connectors",
      { ...baseAttempt, state: "ready", failure: "Waiting for runtime connectors" },
      true,
    ],
    [
      "ready with parent connector reconnecting",
      { ...baseAttempt, state: "ready", failure: "parent connector reconnecting" },
      true,
    ],
    ["ready without failure", { ...baseAttempt, state: "ready" }, false],
    [
      "starting with unrelated failure",
      { ...baseAttempt, state: "starting", failure: "Native execution crashed" },
      false,
    ],
    [
      "failed with Waiting for runtime connectors",
      { ...baseAttempt, state: "failed", failure: "Waiting for runtime connectors" },
      false,
    ],
    [
      "stopped with child connector reconnecting",
      { ...baseAttempt, state: "stopped", failure: "child connector reconnecting" },
      false,
    ],
    [
      "paused with Waiting for runtime connectors",
      { ...baseAttempt, state: "paused", failure: "Waiting for runtime connectors" },
      false,
    ],
  ])("%s -> %s", (_label, attempt, expected) => {
    expect(runtimeReconnecting(attempt)).toBe(expected);
  });

  test("runtimeWorkspaceURL keeps attached tab URL while waiting for runtime connectors", () => {
    const attachedURL =
      "/api/runtime-access?embed=1&path=%2Fruntime%2Fattempt-1%2Fpreview%2Fweb%2F";
    const waiting = {
      ...baseAttempt,
      state: "starting",
      failure: "Waiting for runtime connectors",
    };
    expect(runtimeWorkspaceURL(previewTab, baseAttempt.projectId, [waiting], attachedURL)).toBe(
      attachedURL,
    );
    expect(runtimeWorkspaceURL(previewTab, baseAttempt.projectId, [waiting])).toBeUndefined();
    expect(
      runtimeWorkspaceURL(
        previewTab,
        baseAttempt.projectId,
        [{ ...waiting, state: "failed" }],
        attachedURL,
      ),
    ).toBeUndefined();
  });

  test("resolvePreviewReloadTarget avoids double-redirect replay once isolated origin is redeemed", async () => {
    const previewURL = new URL("./runtime-workspace-preview.tsx", import.meta.url).pathname;
    const accessURL =
      "/api/runtime-access?embed=1&path=%2Fruntime%2F01994a7d-0000-7000-8000-000000000001%2Fpreview%2Fapp%2Fdashboard%3Ftab%3D1";
    const previewOrigin = "https://01994a7d000070008000000000000001-app.runtime.kabiro.example";
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
        import { mock } from "bun:test";
        const solidWeb = await import("@solidjs/web");
        mock.module("@solidjs/web/jsx-dev-runtime", () => ({ ...solidWeb, jsxDEV: () => null, Fragment: () => null }));
        const { resolvePreviewReloadTarget } = await import(${JSON.stringify(previewURL)});
        const accessURL = ${JSON.stringify(accessURL)};
        const previewOrigin = ${JSON.stringify(previewOrigin)};
        const results = [
          { accessURL, previewOrigin, routePath: "/settings", attached: true, originRedeemed: true },
          { accessURL, previewOrigin, routePath: "/", attached: false, originRedeemed: true },
          { accessURL, previewOrigin, routePath: "/settings", attached: false, originRedeemed: true },
          { accessURL, previewOrigin, routePath: "/", attached: false, originRedeemed: false },
          { accessURL, previewOrigin, routePath: "/settings", attached: false, originRedeemed: true, forceReauth: true },
        ].map(resolvePreviewReloadTarget);
        process.stdout.write(JSON.stringify(results));
        `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual([
      { kind: "post-reload" },
      { kind: "navigate", url: `${previewOrigin}/dashboard?tab=1` },
      { kind: "navigate", url: `${previewOrigin}/settings` },
      { kind: "navigate", url: accessURL },
      { kind: "navigate", url: accessURL },
    ]);
  });
});
