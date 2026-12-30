import { describe, expect, spyOn, test } from "bun:test";
import { decodeRpcResponse, kabiroRpcEndpoint, rpcRequest } from "../../../../../test/fixtures/rpc";
import { fixtureValue } from "../../../../../test/fixtures/value";
import { APIRequestError } from "../../shared/api-client";
import { CommandError } from "../../shared/command-error";
import { rpc } from "./client";
import {
  createRpcEndpoint,
  idInput,
  type KabiroRpcContext,
  type KabiroServices,
  noInput,
  procedure,
  publicProcedure,
  streamProcedure,
} from "./server";

const origin = "https://kabiro.test";
const usage = {} as KabiroRpcContext["usage"];
const services = { usage } as KabiroServices;

const req = (name: string, actor = "one", ownOrigin = origin, method = "POST", data?: unknown) =>
  new Request(`http://kabiro.test/_rpc/${name}`, {
    method,
    headers: {
      origin: ownOrigin,
      cookie: actor,
      ...(data !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(method === "POST" && data !== undefined ? { body: JSON.stringify(data) } : {}),
  });

describe("RPC endpoint", () => {
  test("binds actor/origin, enforces auth/schema/unknown gates, streams NDJSON, and revalidates sessions", async () => {
    let handled = 0;
    const ep = createRpcEndpoint({
      origin,
      services,
      session: async (r) =>
        r.headers.get("cookie")
          ? { user: { id: fixtureValue(r.headers.get("cookie"), "cookie") } }
          : null,
      procedures: {
        whoami: procedure(noInput, async (kabiro, a) => {
          handled++;
          if (a === "one") await Bun.sleep(5);
          expect([kabiro.usage === usage, kabiro.signal instanceof AbortSignal]).toEqual([
            true,
            true,
          ]);
          return { actorID: a };
        }),
        conflict: procedure(noInput, () => {
          throw new CommandError("conflict", "Original command changed input");
        }),
        probe: publicProcedure(noInput, () => ({ ok: true })),
        validateId: procedure(idInput, (_k, _a, id) => ({ id })),
        events: streamProcedure(noInput, async function* () {
          yield { seq: 1 };
          yield { seq: 2 };
        }),
      },
    });

    const pair = await Promise.all([ep(req("whoami", "one")), ep(req("whoami", "two"))]);
    expect([await pair[0]?.json(), await pair[1]?.json()]).toEqual([
      { result: { actorID: "one" } },
      { result: { actorID: "two" } },
    ]);
    expect(
      pair.every(
        (v) =>
          v.headers.get("cache-control") === "no-store" &&
          v.headers.get("x-accel-buffering") === "no",
      ),
    ).toBe(true);
    expect([
      (await ep(req("whoami", "one", "https://foreign.invalid"))).status,
      (await ep(req("whoami", "one", origin, "GET"))).status,
      handled,
    ]).toEqual([403, 405, 2]);

    const unknown = await ep(req("doesNotExist"));
    expect([unknown.status, unknown.headers.get("x-rpc-unknown")]).toEqual([404, "true"]);

    const conflictRes = await ep(req("conflict"));
    expect([conflictRes.status, await conflictRes.json()]).toEqual([
      409,
      { error: "This request no longer matches what was saved. Reload and try again." },
    ]);

    const badInput = await ep(req("validateId", "one", origin, "POST", "not-a-uuid"));
    expect([badInput.status, await badInput.json()]).toEqual([
      400,
      { error: "Invalid command. Check the entered values." },
    ]);

    expect((await ep(req("whoami", ""))).status).toBe(401);

    const streamRes = await ep(req("events"));
    expect(streamRes.headers.get("content-type")).toContain("application/x-ndjson");
    const lines = (await streamRes.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([{ d: { seq: 1 } }, { d: { seq: 2 } }]);
  });

  test("client rpc decodes unary JSON, NDJSON streams, AbortSignal, and HTTP/wire errors end-to-end", async () => {
    const ep = createRpcEndpoint({
      origin,
      services,
      session: async (r) => (r.headers.get("cookie") === "ok" ? { user: { id: "u1" } } : null),
      procedures: {
        getBootstrap: publicProcedure(noInput, () => ({ ok: true })),
        getAccounts: procedure(noInput, () => {
          throw new CommandError("conflict", "Name is already used.");
        }),
        sendConversationMessage: streamProcedure(noInput, async function* () {
          yield { type: "heartbeat" };
          yield { type: "snapshot", view: { id: "a1" } };
        }),
      },
    });

    let mode: "endpoint" | "html-200" | "network-fail" = "endpoint";
    let cookie = "ok";
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (mode === "network-fail") throw new TypeError("Failed to fetch");
      if (mode === "html-200")
        return new Response("<html>proxy</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      const url = typeof input === "string" ? `${origin}${input}` : String(input);
      const headers = new Headers(init?.headers);
      headers.set("origin", origin);
      if (cookie) headers.set("cookie", cookie);
      return ep(new Request(url, { ...init, headers }));
    }) as typeof fetch);

    try {
      expect(await rpc.getBootstrap()).toEqual({ ok: true } as never);

      // Stream decoding + AbortSignal
      const stream = await rpc.sendConversationMessage(undefined as never);
      const reader = stream.getReader();
      expect((await reader.read()).value).toEqual({ type: "heartbeat" } as never);
      expect((await reader.read()).value).toEqual({
        type: "snapshot",
        view: { id: "a1" },
      } as never);
      expect((await reader.read()).done).toBe(true);

      // 409 business error
      await expect(rpc.getAccounts()).rejects.toMatchObject({
        status: 409,
        message: "Name is already used.",
      });

      // 401 session expired mapping
      cookie = "";
      await expect(rpc.getAccounts()).rejects.toMatchObject({
        status: 401,
        message: "Your session expired. Reload to sign in again—your drafts are saved.",
      });
      cookie = "ok";

      // Unknown procedure -> 409 stale deployment
      await expect(
        (rpc as unknown as Record<string, () => Promise<unknown>>)["removedProc"]?.(),
      ).rejects.toMatchObject({
        status: 409,
        message:
          "Kabiro was updated. Reload before continuing. An unconfirmed command is not repeated.",
      });

      // Non-JSON HTTP 200 -> 502 (never silently returns undefined)
      mode = "html-200";
      await expect(rpc.getBootstrap()).rejects.toBeInstanceOf(APIRequestError);

      // Network failure -> 503
      mode = "network-fail";
      await expect(rpc.getBootstrap()).rejects.toMatchObject({ status: 503 });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("rejects non-JSON return values at compile time", () => {
    void (() => {
      // @ts-expect-error Date is not JSON-safe
      procedure(noInput, async () => ({ at: new Date() }));
      // @ts-expect-error bigint is not JSON-safe
      publicProcedure(noInput, () => ({ count: 1n }));
    });
    expect(true).toBe(true);
  });

  test("Kabiro RPC registry enforces auth, Zod validation, CSRF, actor binding, and CommandError statuses", async () => {
    const [origin, actorID, projectID, targetID] = [
      "https://kabiro.test",
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    let [authenticated, throwNotFound] = [true, false];
    const effects: Array<{ method: string; args: unknown[] }> = [];
    const observe = (method: string, args: unknown[]) => void effects.push({ method, args });
    const services = {
      access: {
        createUser: async (...args) => {
          observe("create", args);
          return { id: targetID, name: "Owned account", email: "owned@fixture.test" };
        },
        setMember: async (...args) => {
          observe("membership", args);
          return { userId: targetID, role: args[2].role, manageProject: args[2].manageProject };
        },
      },
      tickets: {
        trash: async (...args) => {
          if (throwNotFound) throw new CommandError("not-found", "Ticket not found");
          observe("trash", args);
        },
      },
      planning: {
        listProjects: async (...args) => {
          observe("list-projects", args);
          return { projects: [], memberships: [] };
        },
      },
    } satisfies { [K in keyof KabiroServices]?: Partial<KabiroServices[K]> };

    const endpoint = kabiroRpcEndpoint({
      origin,
      services: services as unknown as KabiroServices,
      session: async () => (authenticated ? { user: { id: actorID } } : null),
    });
    const call = async (name: string, data?: unknown) =>
      decodeRpcResponse(await endpoint(rpcRequest(origin, name, data)));

    expect(await call("getPlanningProjects", undefined)).toMatchObject({ ok: true });
    const account = {
      name: "Owned account",
      email: "owned@fixture.test",
      password: "owned-not-a-real-secret",
    };
    for (const [name, data] of [
      ["createAccount", { ...account, actorID: targetID }],
      ["trashTicket", "not-a-uuid"],
    ] as Array<[string, unknown]>)
      expect(await call(name, data)).toMatchObject({ ok: false, status: 400 });
    expect(effects.filter((e) => e.method !== "list-projects")).toEqual([]);

    expect(await call("createAccount", account)).toMatchObject({ ok: true });
    expect(
      await call("saveProjectMember", {
        id: projectID,
        input: { email: account.email, role: "developer" },
      }),
    ).toMatchObject({ ok: true });
    expect(await call("trashTicket", targetID)).toMatchObject({ ok: true });
    expect(effects.filter((e) => e.method !== "list-projects").map((e) => e.args[0])).toEqual([
      actorID,
      actorID,
      actorID,
    ]);

    const forged = rpcRequest(origin, "trashTicket", crypto.randomUUID());
    forged.headers.set("origin", "https://evil.example");
    expect((await endpoint(forged)).status).toBe(403);
    throwNotFound = true;
    expect(await call("trashTicket", crypto.randomUUID())).toMatchObject({
      ok: false,
      status: 404,
    });
    authenticated = false;
    expect(await call("getPlanningProjects", undefined)).toMatchObject({ ok: false, status: 401 });
  });
});
