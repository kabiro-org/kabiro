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

const makeEndpoint = (
  opts: Partial<Parameters<typeof createServerFunctionEndpoint>[0]> &
    Pick<Parameters<typeof createServerFunctionEndpoint>[0], "handle">,
) =>
  createServerFunctionEndpoint({
    origin,
    services,
    session: async () => ({ user: { id: "actor" } }),
    maintenance: async () => false,
    ...opts,
  });

describe("server function endpoint", () => {
  test("binds actor/origin, enforces auth/maintenance/schema/anonymous gates, and revalidates sessions", async () => {
    let handled = 0;
    const ep = makeEndpoint({
      session: async (r) =>
        r.headers.get("cookie")
          ? { user: { id: fixtureValue(r.headers.get("cookie"), "cookie") } }
          : null,
      async handle(r, { context: { kabiro } }) {
        handled++;
        if (kabiro.actorID === "one") await Bun.sleep(5);
        expect(r.url.startsWith(origin)).toBe(true);
        expect(kabiro.usage).toBe(usage);
        expect(kabiro.signal).toBeInstanceOf(AbortSignal);
        return Response.json({ actorID: kabiro.actorID });
      },
    });
    const pair = await Promise.all([ep(req("one")), ep(req("two"))]);
    expect([await pair[0]?.json(), await pair[1]?.json()]).toEqual([
      { actorID: "one" },
      { actorID: "two" },
    ]);
    expect(
      pair.every(
        (v) =>
          v.headers.get("cache-control") === "no-store" &&
          v.headers.get("x-accel-buffering") === "no",
      ),
    ).toBe(true);
    expect([
      (await ep(req("one", "https://foreign.invalid"))).status,
      (await ep(req("one", origin, "GET"))).status,
      handled,
    ]).toEqual([403, 405, 2]);

    let [maintenance, effects] = [false, 0];
    const writeEp = makeEndpoint({
      maintenance: async () => maintenance,
      async handle(_r, { context: { kabiro } }) {
        try {
          await kabiro.beforeWrite();
          effects++;
          throw new CommandError("conflict", "Original command changed input");
        } catch (cause) {
          const { status, message } = kabiro.toSafeError(cause);
          return Response.json({ status, message });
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

    let schemaCause: unknown;
    try {
      z.uuid().parse("bad");
    } catch (e) {
      schemaCause = e;
    }
    expect(toSafeServerError(schemaCause)).toMatchObject({
      status: 400,
      message: "Invalid command. Check the entered values.",
    });

    let actor: string | null = "one";
    let assertSession: (() => Promise<void>) | undefined;
    const sessEp = makeEndpoint({
      session: async () => (actor ? { user: { id: actor } } : null),
      async handle(_r, { context: { kabiro } }) {
        assertSession = kabiro.assertSession;
        return Response.json({ actor: kabiro.actorID });
      },
    });
    await sessEp(req("one"));
    if (!assertSession) throw new Error("Missing observation context");
    await expect(assertSession()).resolves.toBeUndefined();
    for (const next of ["two", null]) {
      actor = next;
      await expect(assertSession()).rejects.toMatchObject({ status: 403 });
    }

    const anonEp = makeEndpoint({
      session: async () => null,
      async handle(input, { context: { kabiro } }) {
        try {
          const probe = input.headers.get("x-owned-probe");
          if (probe === "write") await kabiro.beforeWrite();
          else if (probe === "auth") kabiro.requireAuth();
          else void kabiro.actorID;
          return Response.json({ ok: true });
        } catch (cause) {
          const { status, message } = kabiro.toSafeError(cause);
          return Response.json({ status, message });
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
    const [lifecycleID, readID] = ["owned-native-stop", "owned-native-read"];
    let effects = 0;
    const ep = makeEndpoint({
      session: async (r) =>
        r.headers.get("cookie") === "owned-session" ? { user: { id: "owner" } } : null,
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
      expect(await (await call(readID)).json()).toEqual({ recorded: "read" });
      expect(effects).toBe(1);
    } finally {
      await server.stop(true);
    }
  }, 10_000);
});

describe("result normalization", () => {
  test.each([
    [
      Object.assign(new Error("Name is already used."), { status: 409 }),
      { status: 409, message: "Name is already used." },
    ],
    [
      Object.assign(
        new Error("The implementation command identity was reused with different input"),
        { status: 409 },
      ),
      {
        status: 409,
        message: "This request no longer matches what was saved. Reload and try again.",
      },
    ],
    [new Error("transport lost"), { message: "transport lost" }],
    [
      Object.assign(new Error("removed function"), { unknownFunction: true }),
      {
        status: 409,
        message:
          "Kabiro was updated. Reload before continuing. An unconfirmed command is not repeated.",
      },
    ],
    [
      Object.assign(new Error("Server function call failed with status 401"), { status: 401 }),
      {
        status: 401,
        message: "Your session expired. Reload to sign in again—your drafts are saved.",
      },
    ],
    [
      Object.assign(new Error("Server function call failed with status 500"), { status: 500 }),
      { message: "Kabiro could not complete that action. Try again." },
    ],
  ])("normalizeServerError maps wire errors cleanly without replay", (input, expected) => {
    expect(normalizeServerError(input)).toMatchObject(expected);
  });
});
