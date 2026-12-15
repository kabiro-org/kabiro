import { describe, expect, test } from "bun:test";
import {
  configureServerFunctionsClient,
  createServerReference,
  invoke,
} from "@solidjs/web/server-functions/client";
import { z } from "zod";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { CommandError } from "../../shared/command-error";
import { configureKabiroFunctionClient } from "./client-transport";
import type { KabiroFunctionContext, KabiroServices } from "./context";
import { createServerFunctionEndpoint } from "./endpoint";
import { serverCall } from "./result";
import { addressFunctionID, createSharedReadTransport } from "./shared-reads";

const origin = "https://kabiro.test";
const usage = {} as KabiroFunctionContext["usage"];
const services = { usage } as KabiroServices;

const req = (actor = "one", ownOrigin = origin, method = "POST") =>
  new Request("http://kabiro.test/_server/data/getUsage-fixture", {
    method,
    headers: { origin: ownOrigin, cookie: actor },
    ...(method === "POST" ? { body: JSON.stringify({ actorID: "forged" }) } : {}),
  });

describe("server function endpoint", () => {
  test("binds actor/origin, enforces auth/maintenance/fresh/schema/anonymous gates, and revalidates sessions", async () => {
    let handled = 0;
    const ep = createServerFunctionEndpoint({
      origin,
      services,
      session: async (r) =>
        r.headers.get("cookie")
          ? { user: { id: fixtureValue(r.headers.get("cookie"), "cookie") } }
          : null,
      maintenance: async () => false,
      requireFresh: async () => {},
      async handle(r, { context }) {
        handled++;
        if (context.kabiro.actorID === "one") await Bun.sleep(5);
        expect(r.url.startsWith(origin)).toBe(true);
        expect(context.kabiro.usage).toBe(usage);
        expect(context.kabiro.signal).toBeInstanceOf(AbortSignal);
        return Response.json({ actorID: context.kabiro.actorID });
      },
    });
    const pair = await Promise.all([ep(req("one")), ep(req("two"))]);
    expect(await pair[0]?.json()).toEqual({ actorID: "one" });
    expect(await pair[1]?.json()).toEqual({ actorID: "two" });
    expect(pair.every((v) => v.headers.get("cache-control") === "no-store")).toBe(true);
    expect(pair.every((v) => v.headers.get("x-accel-buffering") === "no")).toBe(true);
    expect((await ep(req("", origin))).status).toBe(401);
    expect((await ep(req("one", "https://foreign.invalid"))).status).toBe(403);
    expect((await ep(req("one", origin, "GET"))).status).toBe(405);
    expect(handled).toBe(2);

    let maintenance = false;
    let fresh = true;
    let effects = 0;
    const writeEp = createServerFunctionEndpoint({
      origin,
      services,
      session: async () => ({ user: { id: "actor" } }),
      maintenance: async () => maintenance,
      requireFresh: async () => {
        if (!fresh) throw new Error("stale session");
      },
      async handle(_r, { context: { kabiro } }) {
        return Response.json(
          await kabiro.run(async () => {
            await kabiro.beforeWrite(true);
            effects++;
            throw new CommandError("conflict", "Original command changed input");
          }),
        );
      },
    });
    maintenance = true;
    expect(await (await writeEp(req())).json()).toMatchObject({ ok: false, status: 503 });
    maintenance = false;
    fresh = false;
    expect(await (await writeEp(req())).json()).toMatchObject({ ok: false, status: 403 });
    expect(effects).toBe(0);
    fresh = true;
    expect(await (await writeEp(req())).json()).toEqual({
      ok: false,
      status: 409,
      message: "Original command changed input",
    });
    expect(effects).toBe(1);

    const schemaEp = createServerFunctionEndpoint({
      origin,
      services,
      session: async () => ({ user: { id: "actor" } }),
      maintenance: async () => false,
      requireFresh: async () => {},
      handle: async (_r, { context }) =>
        Response.json(await context.kabiro.run(async () => z.uuid().parse("bad"))),
    });
    expect(await (await schemaEp(req())).json()).toEqual({
      ok: false,
      status: 400,
      message: "Invalid command. Check the entered values.",
    });

    let actor: string | null = "one";
    let assertSession: (() => Promise<void>) | undefined;
    let classify: KabiroFunctionContext["run"] | undefined;
    const sessEp = createServerFunctionEndpoint({
      origin,
      services,
      session: async () => (actor ? { user: { id: actor } } : null),
      maintenance: async () => false,
      requireFresh: async () => {},
      async handle(_r, { context }) {
        assertSession = context.kabiro.assertSession;
        classify = context.kabiro.run;
        return Response.json({ actor: context.kabiro.actorID });
      },
    });
    await sessEp(req("one"));
    if (!assertSession || !classify) throw new Error("Missing observation context");
    expect(await classify(assertSession)).toMatchObject({ ok: true });
    actor = "two";
    expect(await classify(assertSession)).toMatchObject({ ok: false, status: 403 });
    actor = null;
    expect(await classify(assertSession)).toMatchObject({ ok: false, status: 403 });

    let anonCalls = 0;
    const anonEp = createServerFunctionEndpoint({
      origin,
      services,
      publicFunctionIDs: new Set(["getBootstrap-fixture"]),
      session: async () => null,
      maintenance: async () => false,
      requireFresh: async () => {
        throw new Error("Anonymous requests cannot confirm identity");
      },
      async handle(input, { context: { kabiro } }) {
        anonCalls++;
        return Response.json(
          await kabiro.run(async () => {
            if (input.headers.get("x-owned-probe") === "write") await kabiro.beforeWrite(false);
            return kabiro.actorID;
          }),
        );
      },
    });
    for (const probe of ["actor", "write"])
      expect(
        await (
          await anonEp(
            new Request(`${origin}/_server/data/getBootstrap-fixture`, {
              method: "POST",
              headers: { origin, "x-owned-probe": probe },
            }),
          )
        ).json(),
      ).toMatchObject({ ok: false, status: 403 });
    for (const path of [
      "/_server/data/getBootstrap-fixture-suffix",
      "/_server/data/getAccounts-fixture",
      "/_server/getBootstrap-fixture",
    ])
      expect(
        (await anonEp(new Request(`${origin}${path}`, { method: "POST", headers: { origin } })))
          .status,
      ).toBe(401);
    expect(anonCalls).toBe(2);
  });

  test("active authenticated HTTP handlers outlast socket idleTimeout", async () => {
    const lifecycleID = "owned-native-stop";
    const readID = "owned-native-read";
    let effects = 0;
    const ep = createServerFunctionEndpoint({
      origin,
      services,
      session: async (r) =>
        r.headers.get("cookie") === "owned-session" ? { user: { id: "owner" } } : null,
      maintenance: async () => false,
      requireFresh: async () => {},
      functionIDs: new Set([lifecycleID, readID]),
      async handle(input, { context: { kabiro } }) {
        const lifecycle = new URL(input.url).pathname.endsWith(lifecycleID);
        if (lifecycle) {
          z.uuid().parse((await input.json()).attemptID);
          await kabiro.beforeWrite(false);
          effects++;
        }
        await Bun.sleep(2100);
        return Response.json({ recorded: lifecycle ? "paused" : "read" });
      },
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 1,
      fetch: (r) => ep(r),
    });
    const call = (id: string) =>
      fetch(`${server.url}_server/data/${id}`, {
        method: "POST",
        headers: { origin, cookie: "owned-session", "content-type": "application/json" },
        body: JSON.stringify({ attemptID: crypto.randomUUID() }),
        signal: AbortSignal.timeout(6000),
      });
    try {
      expect(await (await call(lifecycleID)).json()).toEqual({ recorded: "paused" });
      expect(effects).toBe(1);
      expect(await (await call(readID)).json()).toEqual({ recorded: "read" });
      expect(effects).toBe(1);
    } finally {
      await server.stop(true);
    }
  }, 10_000);
});

describe("shared-reads, result normalization, and client transport", () => {
  function fakeServer() {
    const requests: {
      address: string;
      body: unknown;
      release(): void;
      signal?: AbortSignal | undefined;
    }[] = [];
    const send = (address: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        requests.push({
          address,
          body: init.body,
          signal: init.signal ?? undefined,
          release: () => resolve(new Response(`answer-${requests.length}`)),
        });
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      });
    return { requests, send };
  }

  const callRead = (
    transport: { fetch: (address: string, init: RequestInit) => Promise<Response> | Response },
    id: string,
    body: string,
    signal?: AbortSignal,
  ) =>
    Promise.resolve(
      transport.fetch(`/_server/data/${id}`, {
        method: "POST",
        body,
        ...(signal ? { signal } : {}),
      }),
    );

  test("shared read transport deduplicates in-flight reads and clears across writes/invalidations", async () => {
    expect(addressFunctionID("/_server/data/abc%2Fdef?args=1")).toBe("abc/def");
    expect(addressFunctionID("/_server/xyz")).toBe("xyz");

    const s1 = fakeServer();
    const t1 = createSharedReadTransport({ isRead: (id) => id.startsWith("read"), send: s1.send });
    const [r1, r2, r3, r4] = [
      callRead(t1, "read-a", '["t1"]'),
      callRead(t1, "read-a", '["t1"]'),
      callRead(t1, "read-a", '["t2"]'),
      callRead(t1, "read-b", '["t1"]'),
    ];
    expect(s1.requests).toHaveLength(3);
    for (const r of s1.requests) r.release();
    const [a, b] = await Promise.all([r1, r2]);
    expect(a).not.toBe(b);
    expect(await a.text()).toBe(await b.text());
    await Promise.all([r3, r4]);
    const later = callRead(t1, "read-a", '["t1"]');
    expect(s1.requests).toHaveLength(4);
    s1.requests[3]?.release();
    await later;
    expect(t1.pending()).toBe(0);

    const s2 = fakeServer();
    const t2 = createSharedReadTransport({ isRead: (id) => id.startsWith("read"), send: s2.send });
    const [before, write, during, again] = [
      callRead(t2, "read-a", "[]"),
      callRead(t2, "save-a", "[]"),
      callRead(t2, "read-a", "[]"),
      callRead(t2, "save-a", "[]"),
    ];
    expect(s2.requests.map((r) => r.address.split("/").pop())).toEqual([
      "read-a",
      "save-a",
      "read-a",
      "save-a",
    ]);
    for (const r of s2.requests) r.release();
    await Promise.all([before, write, during, again]);

    const s3 = fakeServer();
    const t3 = createSharedReadTransport({ isRead: () => true, send: s3.send });
    const older = callRead(t3, "read-a", "[]");
    t3.invalidate();
    const newer = callRead(t3, "read-a", "[]");
    const joined = callRead(t3, "read-a", "[]");
    expect(s3.requests).toHaveLength(2);
    for (const r of s3.requests) r.release();
    await Promise.all([older, newer, joined]);

    const sent: string[] = [];
    const t4 = createSharedReadTransport({
      isRead: () => true,
      send: async (addr) => {
        sent.push(addr);
        throw new Error("offline");
      },
    });
    const settled = await Promise.allSettled([
      callRead(t4, "read-a", "[]"),
      callRead(t4, "read-a", "[]"),
    ]);
    expect(settled.map((s) => s.status)).toEqual(["rejected", "rejected"]);
    expect(sent).toHaveLength(1);
    await expect(callRead(t4, "read-a", "[]")).rejects.toThrow("offline");
    expect(sent).toHaveLength(2);

    const s5 = fakeServer();
    const t5 = createSharedReadTransport({ isRead: () => true, send: s5.send });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const abortedCaller = callRead(t5, "read-a", "[]", c1.signal);
    c1.abort();
    const survivingCaller = callRead(t5, "read-a", "[]", c2.signal);
    expect(s5.requests).toHaveLength(1);
    s5.requests[0]?.release();
    await expect(abortedCaller).rejects.toThrow();
    expect(await (await survivingCaller).text()).toBe("answer-1");
  });

  test("server function endpoint gzip-compresses JSON responses > 1 KiB when client accepts gzip", async () => {
    const origin = "https://kabiro.example";
    const bigPayload = { data: "x".repeat(2048) };
    const ep = createServerFunctionEndpoint({
      origin,
      services: {} as KabiroServices,
      session: async () => ({ user: { id: "actor" } }),
      maintenance: async () => false,
      requireFresh: async () => {},
      handle: async () => Response.json(bigPayload),
    });
    const compressed = await ep(
      new Request(`${origin}/_server/data/big`, {
        method: "POST",
        headers: { origin, "accept-encoding": "gzip, br" },
      }),
    );
    expect(compressed.headers.get("content-encoding")).toBe("gzip");
    expect(compressed.headers.get("vary")).toContain("Accept-Encoding");
    expect(compressed.headers.get("cache-control")).toBe("no-store");
    const decoded = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await compressed.bytes())));
    expect(decoded).toEqual(bigPayload);

    const uncompressed = await ep(
      new Request(`${origin}/_server/data/big`, {
        method: "POST",
        headers: { origin, "accept-encoding": "gzip;q=0" },
      }),
    );
    expect(uncompressed.headers.get("content-encoding")).toBeNull();
    expect(await uncompressed.json()).toEqual(bigPayload);
  });

  test("serverCall normalizes errors without replay and configureKabiroFunctionClient forwards signal", async () => {
    await expect(
      serverCall(Promise.resolve({ ok: false, status: 409, message: "Name is already used." })),
    ).rejects.toMatchObject({ status: 409, message: "Name is already used." });
    await expect(
      serverCall(
        Promise.resolve({
          ok: false,
          status: 409,
          message: "The implementation command identity was reused with different input",
        }),
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: "This request no longer matches what was saved. Reload and try again.",
    });
    let calls = 0;
    await expect(
      serverCall(
        (() => {
          calls++;
          return Promise.reject(new Error("transport lost"));
        })(),
      ),
    ).rejects.toThrow("transport lost");
    expect(calls).toBe(1);
    await expect(
      serverCall(
        Promise.reject(Object.assign(new Error("removed function"), { unknownFunction: true })),
      ),
    ).rejects.toMatchObject({
      status: 409,
      message:
        "Kabiro was updated. Reload before continuing. An unconfirmed command is not repeated.",
    });
    await expect(
      serverCall(
        Promise.reject(
          Object.assign(new Error("Server function call failed with status 401"), { status: 401 }),
        ),
      ),
    ).rejects.toMatchObject({
      status: 401,
      message: "Your session expired. Reload to sign in again—your drafts are saved.",
    });
    await expect(
      serverCall(
        Promise.reject(
          Object.assign(new Error("Server function call failed with status 500"), { status: 500 }),
        ),
      ),
    ).rejects.toMatchObject({
      message: "Kabiro could not complete that action. Try again.",
    });

    const sent: RequestInit[] = [];
    const ordinary = createServerReference("owned-command");
    const ctrl = new AbortController();
    try {
      configureKabiroFunctionClient();
      configureServerFunctionsClient({
        endpoint: "https://owned-functions.invalid/_server",
        fetch: async (_addr, init) => {
          sent.push(init);
          throw new Error("Owned transport failure");
        },
      });
      await expect(invoke(ordinary, { signal: ctrl.signal })).rejects.toThrow(
        "Owned transport failure",
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]?.signal).toBe(ctrl.signal);
      expect(sent[0]?.method).toBe("POST");
    } finally {
      configureServerFunctionsClient({
        endpoint: "/_server",
        fetch: null,
        prepareRequest: (init) => init,
      });
    }
  });
});
