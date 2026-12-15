import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { CommandError } from "../../shared/command-error";
import type { KabiroFunctionContext, KabiroServices } from "./context";
import { createServerFunctionEndpoint } from "./endpoint";
import { serverCall } from "./result";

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

describe("result normalization", () => {
  test("serverCall normalizes errors without replay", async () => {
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
  });
});
