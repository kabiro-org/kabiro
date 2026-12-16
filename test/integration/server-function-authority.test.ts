import { expect, test } from "bun:test";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { uid } from "../fixtures/integration-helpers";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

test("compiled server functions enforce auth, Fresh Auth, maintenance, Zod validation, and actor binding", async () => {
  const [origin, actorID, projectID, targetID] = ["https://kabiro.test", uid(), uid(), uid()];
  let authenticated = true;
  let fresh = false;
  let maintenance = false;
  const effects: Array<{ method: string; args: unknown[] }> = [];
  const observe = (method: string, args: unknown[]) => void effects.push({ method, args });

  const services = {
    access: {
      authentication: async (actor, current) => ({
        fresh: current,
        email: `${actor}@fixture.test`,
        companySignIn: false,
      }),
      createUser: async (...args) => {
        observe("create", args);
        return { id: targetID, name: "Owned account", email: "owned@fixture.test" };
      },
      setMember: async (...args) => {
        observe("membership", args);
        return { userId: targetID, role: args[2].role, manageProject: args[2].manageProject };
      },
      removeMember: async (...args) => observe("remove-member", args),
    },
    tickets: {
      trash: async (...args) => {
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

  const endpoint = await compiledKabiroEndpoint({
    origin,
    services: services as unknown as KabiroServices,
    session: async () => (authenticated ? { user: { id: actorID } } : null),
    maintenance: async () => maintenance,
    requireFresh: async () => {
      if (!fresh) throw new Error("Stale fixture session");
    },
  });
  const call = async (name: string, args: unknown[]) =>
    decodeResponse(await endpoint(await kabiroFunctionRequest(origin, name, args)));

  // Read succeeds with authenticated actor
  expect(await call("getAuthenticationState", [])).toMatchObject({
    ok: true,
    value: { fresh: false },
  });

  const account = {
    name: "Owned account",
    email: "owned@fixture.test",
    password: "owned-not-a-real-secret",
  };

  // Fresh write rejects stale session (403)
  expect(await call("createAccount", [account])).toMatchObject({ ok: false, status: 403 });
  expect(effects).toEqual([]);

  // Maintenance mode blocks writes (503)
  fresh = true;
  maintenance = true;
  expect(await call("createAccount", [account])).toMatchObject({ ok: false, status: 503 });
  expect(await call("trashTicket", [targetID])).toMatchObject({ ok: false, status: 503 });
  expect(effects).toEqual([]);

  // Zod validator rejects forged/malformed args (400)
  maintenance = false;
  for (const [name, args] of [
    ["createAccount", [{ ...account, actorID: targetID }]],
    ["removeProjectMember", ["not-a-uuid", targetID]],
    ["trashTicket", ["not-a-uuid"]],
  ] as Array<[string, unknown[]]>) {
    expect(await call(name, args)).toMatchObject({ ok: false, status: 400 });
  }
  expect(effects).toEqual([]);

  // Valid writes bind authenticated actor
  expect(await call("createAccount", [account])).toMatchObject({ ok: true });
  expect(
    await call("saveProjectMember", [projectID, { email: account.email, role: "developer" }]),
  ).toMatchObject({ ok: true });
  expect(await call("trashTicket", [targetID])).toMatchObject({ ok: true });
  expect(effects.map((e) => e.args[0])).toEqual([actorID, actorID, actorID]);

  // Unauthenticated session rejected (401)
  authenticated = false;
  expect(
    (await endpoint(await kabiroFunctionRequest(origin, "getPlanningProjects", []))).status,
  ).toBe(401);
});

test("compiled endpoint rejects cross-origin CSRF POSTs and maps CommandError statuses", async () => {
  const origin = "https://kabiro.test";
  const actor = uid();
  const endpoint = await compiledKabiroEndpoint({
    origin,
    session: async () => ({ user: { id: actor } }),
    maintenance: async () => false,
    requireFresh: async () => {},
    services: {
      tickets: {
        trash: async () => {
          throw new CommandError("not-found", "Ticket not found");
        },
      },
    } as unknown as KabiroServices,
  });

  const forged = await kabiroFunctionRequest(origin, "trashTicket", [uid()]);
  forged.headers.set("origin", "https://evil.example");
  expect((await endpoint(forged)).status).toBe(403);

  const missing = await decodeResponse(
    await endpoint(await kabiroFunctionRequest(origin, "trashTicket", [uid()])),
  );
  expect(missing).toMatchObject({ ok: false, status: 404 });
});
