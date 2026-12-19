import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { CommandError } from "../../shared/command-error";
import type { KabiroFunctionContext, KabiroServices } from "./context";
import { createServerFunctionEndpoint, toSafeServerError } from "./endpoint";
import { normalizeServerError } from "./result";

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
  test("binds actor/origin, enforces auth/maintenance/schema/anonymous gates, and revalidates sessions", async () => {
    let handled = 0;
    const ep = createServerFunctionEndpoint({
      origin,
      services,
      session: async (r) =>
        r.headers.get("cookie")
          ? { user: { id: fixtureValue(r.headers.get("cookie"), "cookie") } }
          : null,
      maintenance: async () => false,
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
    expect((await ep(req("one", "https://foreign.invalid"))).status).toBe(403);
    expect((await ep(req("one", origin, "GET"))).status).toBe(405);
    expect(handled).toBe(2);

    let maintenance = false;
    let effects = 0;
    const writeEp = createServerFunctionEndpoint({
      origin,
      services,
      session: async () => ({ user: { id: "actor" } }),
      maintenance: async () => maintenance,
      async handle(_r, { context: { kabiro } }) {
        try {
          await kabiro.beforeWrite();
          effects++;
          throw new CommandError("conflict", "Original command changed input");
        } catch (cause) {
          const safe = kabiro.toSafeError(cause);
          return Response.json({ status: safe.status, message: safe.message });
        }
      },
    });
    maintenance = true;
    expect(await (await writeEp(req())).json()).toMatchObject({ status: 503 });
    expect(effects).toBe(0);
    maintenance = false;
    expect(await (await writeEp(req())).json()).toEqual({
      status: 409,
      message: "This request no longer matches what was saved. Reload and try again.",
    });
    expect(effects).toBe(1);

    const schemaErr = toSafeServerError(
      (() => {
        try {
          z.uuid().parse("bad");
        } catch (e) {
          return e;
        }
      })(),
    );
    expect(schemaErr).toMatchObject({
      status: 400,
      message: "Invalid command. Check the entered values.",
    });

    let actor: string | null = "one";
    let assertSession: (() => Promise<void>) | undefined;
    const sessEp = createServerFunctionEndpoint({
      origin,
      services,
      session: async () => (actor ? { user: { id: actor } } : null),
      maintenance: async () => false,
      async handle(_r, { context }) {
        assertSession = context.kabiro.assertSession;
        return Response.json({ actor: context.kabiro.actorID });
      },
    });
    await sessEp(req("one"));
    if (!assertSession) throw new Error("Missing observation context");
    await expect(assertSession()).resolves.toBeUndefined();
    actor = "two";
    await expect(assertSession()).rejects.toMatchObject({ status: 403 });
    actor = null;
    await expect(assertSession()).rejects.toMatchObject({ status: 403 });

    const anonEp = createServerFunctionEndpoint({
      origin,
      services,
      session: async () => null,
      maintenance: async () => false,
      async handle(input, { context: { kabiro } }) {
        try {
          if (input.headers.get("x-owned-probe") === "write") await kabiro.beforeWrite();
          else if (input.headers.get("x-owned-probe") === "auth") kabiro.requireAuth();
          else void kabiro.actorID;
          return Response.json({ ok: true });
        } catch (cause) {
          const safe = kabiro.toSafeError(cause);
          return Response.json({ status: safe.status, message: safe.message });
        }
      },
    });
    for (const probe of ["actor", "auth", "write"])
      expect(
        await (
          await anonEp(
            new Request(`${origin}/_server/data/getAccounts-fixture`, {
              method: "POST",
              headers: { origin, "x-owned-probe": probe },
            }),
          )
        ).json(),
      ).toMatchObject({ status: 401 });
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
      functionIDs: new Set([lifecycleID, readID]),
      async handle(input, { context: { kabiro } }) {
        const lifecycle = new URL(input.url).pathname.endsWith(lifecycleID);
        if (lifecycle) {
          z.uuid().parse((await input.json()).attemptID);
          await kabiro.beforeWrite();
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
  test("normalizeServerError maps wire errors cleanly without replay", () => {
    expect(
      normalizeServerError(Object.assign(new Error("Name is already used."), { status: 409 })),
    ).toMatchObject({ status: 409, message: "Name is already used." });
    expect(
      normalizeServerError(
        Object.assign(
          new Error("The implementation command identity was reused with different input"),
          {
            status: 409,
          },
        ),
      ),
    ).toMatchObject({
      status: 409,
      message: "This request no longer matches what was saved. Reload and try again.",
    });
    expect(normalizeServerError(new Error("transport lost"))).toMatchObject({
      message: "transport lost",
    });
    expect(
      normalizeServerError(Object.assign(new Error("removed function"), { unknownFunction: true })),
    ).toMatchObject({
      status: 409,
      message:
        "Kabiro was updated. Reload before continuing. An unconfirmed command is not repeated.",
    });
    expect(
      normalizeServerError(
        Object.assign(new Error("Server function call failed with status 401"), { status: 401 }),
      ),
    ).toMatchObject({
      status: 401,
      message: "Your session expired. Reload to sign in again—your drafts are saved.",
    });
    expect(
      normalizeServerError(
        Object.assign(new Error("Server function call failed with status 500"), { status: 500 }),
      ),
    ).toMatchObject({
      message: "Kabiro could not complete that action. Try again.",
    });
  });
});
