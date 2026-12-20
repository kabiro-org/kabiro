import { describe, expect, test } from "bun:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
import type { ServerWebSocket } from "bun";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import type { RuntimeAttempt } from "./contracts";
import { createRuntimeDemand, runtimeDocumentRequest } from "./demand";
import {
  appRequestFailureResponse,
  previewAttachmentFailure,
  previewBridgeResponse,
  scopeRuntimeEmbedding,
} from "./embedding";
import { RuntimeHub, type RuntimeSocketData } from "./hub";
import {
  retryableMainPreview,
  runtimeReconnecting,
  runtimeStateLabel,
  runtimeWorkspaceURL,
} from "./runtime-workspace-state";
import { runtimeAppOrigins, runtimePublicKabiroOrigin } from "./substrate-template";

const R = (url: string, init?: RequestInit) => new Request(url, init);

describe("runtime workspace state, demand, origins, and embedding", () => {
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
      retryableMainPreview({ ...st, state: "failed" }, "other-project"),
      retryableMainPreview({ ...st, currentStaging: false, state: "failed" }, pid),
      retryableMainPreview({ ...ready, state: "failed" }, pid),
      retryableMainPreview(undefined, pid),
    ]).toEqual([true, true, false, false, false, false]);
    for (const s of ["starting", "paused", "ready"])
      expect(retryableMainPreview({ ...st, state: s }, pid)).toBe(false);

    const pURL = "/api/runtime-access?embed=1&path=%2Fruntime%2Fattempt-1%2Fpreview%2Fweb%2F";
    const stURL = "/api/runtime-access?embed=1&path=%2Fruntime%2Fattempt-1%2Fapp%2F";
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
    const reconn = { ...ready, state: "starting", readyAt: "2026-01-01T00:00:00Z" };
    const stTab: WorkspaceTab = { ...ide, view: "preview", id: "preview:staging" };

    expect([
      url(preview, pid, [], undefined, apps),
      url(formsTab, pid, [staged], undefined, stagedApps)?.includes("app-forms"),
      url(preview, pid, [ready]),
      url(preview, pid, [reconn], pURL),
      url(stTab, pid, [{ ...ready, runtimeKind: "staging" }]),
      url(stTab, pid, [{ ...ready, runtimeKind: "staging" }], undefined, [], false, true),
      url(stTab, pid, [{ ...ready, runtimeKind: "staging", state: "reconnecting" }], stURL),
    ]).toEqual([pURL, true, pURL, pURL, stURL, stURL, stURL]);
    const pausedURL = url(preview, pid, [paused]);
    expect([Boolean(pausedURL), url(preview, pid, [paused], pausedURL, [], false)]).toEqual([
      true,
      pausedURL,
    ]);

    const denied: Array<Parameters<typeof url>> = [
      [ide, pid, [], undefined, apps],
      [preview, "other-project", [], undefined, apps],
      [preview, pid, [], undefined, []],
      [formsTab, pid, [{ ...staged, state: "starting" }], undefined, stagedApps],
      [ide, pid, [ready]],
      [preview, pid, [{ ...ready, id: "replacement" }]],
      [preview, pid, [paused], undefined, [], false],
      [preview, pid, [reconn]],
      [preview, pid, [{ ...ready, state: "starting" }], pURL],
      [preview, pid, [{ ...reconn, state: "stopped" }], pURL],
      [stTab, pid, [ready]],
      [{ ...ide, view: "ticket" }, pid, [ready]],
      [preview, pid, [{ ...ready, workspaceId: undefined }]],
      [
        stTab,
        pid,
        [{ ...ready, runtimeKind: "staging", state: "paused" }],
        undefined,
        [],
        false,
        true,
      ],
      [preview, pid, [ready], undefined, apps, false, true],
      ...["pending", "starting", "failed", "stopped", "cancelled"].map(
        (s): Parameters<typeof url> => [preview, pid, [{ ...ready, state: s }]],
      ),
    ];
    for (const args of denied) expect(url(...args)).toBeUndefined();
    for (const [s, lb] of [
      ["ready", "Running"],
      ["starting", "Starting"],
      ["paused", "Paused"],
      [undefined, "Preparing"],
      ["quarantined", "Quarantined"],
    ] as const)
      expect(runtimeStateLabel(s)).toBe(lb);
  });

  test("createRuntimeDemand handles navigation, fast-path, single resume, terminal states, and idle fallback", async () => {
    expect([
      runtimeDocumentRequest(R("https://app/events")),
      runtimeDocumentRequest(R("https://app/", { headers: { "sec-fetch-mode": "navigate" } })),
      runtimeDocumentRequest(
        R("https://app/", { method: "POST", headers: { "sec-fetch-mode": "navigate" } }),
      ),
    ]).toEqual([false, true, false]);

    let [state, resumes, time, uses] = ["paused", 0, 0, 0];
    const d1 = createRuntimeDemand(
      {
        get: async () => ({ state, failure: null }),
        resumeForApp: async () => {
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
      let [s, r] = [init, 0];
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

    let [gets, fastUses] = [0, 0];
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

    let [fbState, fbReady, idleClaimed, fbTime] = ["paused", true, true, 0];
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
        waitForUpdate: async (_id, ms) => {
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

  test("runtimeAppOrigins binds ports to origins and rejects non-origins", () => {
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
    for (const o of "file:///tmp/kabiro https://kabiro.example/path https://a:s@kabiro.example https://kabiro.example?t=1 not-an-origin".split(
      " ",
    ))
      expect(() => runtimePublicKabiroOrigin(o)).toThrow();
  });

  test.each([
    ["Runtime request timed out", 504, "App response timed out"],
    ["channel request failed", 503, "App could not be reached"],
  ] as const)("appRequestFailureResponse translates %s", async (msg, status, readText) => {
    const id = crypto.randomUUID();
    const err = new Error(msg);
    for (const ch of ["app", "preview/app", "preview/app-admin"]) {
      const u = `http://app.test/runtime/${id}/${ch}/api/support-requests`;
      const read = appRequestFailureResponse(R(u), err);
      expect([read?.status, read?.headers.get("cache-control")]).toEqual([status, "no-store"]);
      expect((await read?.json())?.error).toContain(readText);
      const write = appRequestFailureResponse(R(u, { method: "POST", body: "{}" }), err);
      expect((await write?.json())?.error).toContain(
        "did not confirm whether this change finished",
      );
    }
    expect([
      appRequestFailureResponse(
        R(`http://app.test/runtime/${id}/preview/app/api/x`),
        new Error("private"),
      ),
      appRequestFailureResponse(R(`http://app.test/runtime/${id}/ide/api/file`), err),
    ]).toEqual([undefined, undefined]);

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
        .catch((c) => appRequestFailureResponse(req, c));
      await Bun.sleep(0);
      hub.message(
        sock,
        JSON.stringify({
          type: "stream-error",
          streamId: frames.find((v) => v.type === "http-request")?.streamId ?? "",
          error: msg,
        }),
      );
      expect((await p)?.status).toBe(status);
    } finally {
      hub.revoke("attempt");
    }
  });

  test("previewAttachmentFailure and scopeRuntimeEmbedding enforce CSP, bridge injection, and encodings", async () => {
    const origin = "https://kabiro.example";
    const path = "/runtime/01994a7d-0000-7000-8000-000000000001/preview/app/";
    const nav = () => R(`${origin}${path}`, { headers: { "sec-fetch-mode": "navigate" } });
    const r503 = previewAttachmentFailure(
      nav(),
      origin,
      Response.json({ error: "private" }, { status: 503 }),
    );
    expect([r503.status, r503.headers.get("cache-control")]).toEqual([503, "private, no-store"]);
    expect(r503.headers.get("content-security-policy")).toContain(
      `frame-ancestors 'self' ${origin}`,
    );
    const body = await r503.text();
    expect([body.includes('"retryable":true'), body.includes("private")]).toEqual([true, false]);
    expect(
      await previewAttachmentFailure(
        nav(),
        origin,
        Response.json({ error: "p" }, { status: 500 }),
      ).text(),
    ).toContain('"retryable":false');
    const orig = Response.json({ retained: true }, { status: 200 });
    expect(previewAttachmentFailure(nav(), origin, orig)).toBe(orig);

    const bridge = `/runtime/${crypto.randomUUID()}/app/__kabiro/review-bridge.js`;
    const r2 = scopeRuntimeEmbedding(
      new Response("<html><body><button>Ok</button></body></html>", {
        headers: {
          "content-type": "text/html",
          "content-security-policy": "default-src 'none'; script-src 'nonce-app'",
          "content-length": "20",
        },
      }),
      origin,
      bridge,
    );
    expect([
      r2.headers.get("content-length"),
      (await r2.text()).endsWith(`<script defer src="${bridge}"></script>`),
    ]).toEqual([null, true]);
    for (const enc of ["gzip", "br"] as const) {
      const html = "<!doctype html><button>Working App</button>";
      const rc = scopeRuntimeEmbedding(
        new Response(enc === "gzip" ? gzipSync(html) : brotliCompressSync(html), {
          headers: { "content-type": "text/html", "content-encoding": enc },
        }),
        origin,
        bridge,
      );
      expect([
        rc.headers.get("content-encoding"),
        (await rc.text()).includes(`<script defer src="${bridge}"></script>`),
      ]).toEqual([null, true]);
    }
    expect(previewBridgeResponse(origin).headers.get("cache-control")).toBe(
      "public, max-age=86400",
    );
    const r304 = scopeRuntimeEmbedding(
      new Response(null, { status: 304, headers: { "x-frame-options": "DENY", etag: "original" } }),
      origin,
    );
    expect([
      r304.headers.get("x-frame-options"),
      r304.headers.get("content-security-policy"),
    ]).toEqual([null, `frame-ancestors 'self' ${origin}`]);
    expect(() => scopeRuntimeEmbedding(new Response(), "file:///tmp/kabiro")).toThrow();
  });

  test.each([
    [undefined, undefined, undefined, false],
    ["starting", undefined, undefined, false],
    ["starting", "2026-01-01T00:00:00Z", undefined, true],
    ["reconnecting", undefined, undefined, true],
    ["ready", "2026-01-01T00:00:00Z", undefined, false],
    ["starting", "2026-01-01T00:00:00Z", "crashed", false],
    ["failed", "2026-01-01T00:00:00Z", undefined, false],
    ["paused", "2026-01-01T00:00:00Z", undefined, false],
  ] as const)(
    "runtimeReconnecting state=%s readyAt=%s failure=%s -> %s",
    (state, readyAt, failure, expected) => {
      expect(
        runtimeReconnecting(
          state
            ? { ...ready, state, ...(readyAt ? { readyAt } : {}), ...(failure ? { failure } : {}) }
            : undefined,
        ),
      ).toBe(expected);
    },
  );

  test("resolvePreviewReloadTarget avoids double-redirect replay once origin is redeemed", async () => {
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
      const sw = await import("@solidjs/web");
      mock.module("@solidjs/web/jsx-dev-runtime", () => ({ ...sw, jsxDEV: () => null, Fragment: () => null }));
      const { resolvePreviewReloadTarget } = await import(${JSON.stringify(previewURL)});
      const [accessURL, previewOrigin] = [${JSON.stringify(accessURL)}, ${JSON.stringify(previewOrigin)}];
      process.stdout.write(JSON.stringify([
        { accessURL, previewOrigin, routePath: "/settings", attached: true, originRedeemed: true },
        { accessURL, previewOrigin, routePath: "/", attached: false, originRedeemed: true },
        { accessURL, previewOrigin, routePath: "/settings", attached: false, originRedeemed: true },
        { accessURL, previewOrigin, routePath: "/", attached: false, originRedeemed: false },
        { accessURL, previewOrigin, routePath: "/settings", attached: false, originRedeemed: true, forceReauth: true },
      ].map(resolvePreviewReloadTarget)));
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
