import { expect, test } from "bun:test";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { uid } from "../fixtures/integration-helpers";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

test("compiled server functions enforce auth, maintenance, Zod validation, and actor binding", async () => {
  const [origin, actorID, projectID, targetID] = ["https://kabiro.test", uid(), uid(), uid()];
  let authenticated = true;
  let maintenance = false;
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
  });
  const call = async (name: string, data?: unknown) =>
    decodeResponse(await endpoint(await kabiroFunctionRequest(origin, name, data)));

  // Read succeeds with authenticated actor
  expect(await call("getPlanningProjects", undefined)).toMatchObject({
    ok: true,
    value: { projects: [], memberships: [] },
  });

  const account = {
    name: "Owned account",
    email: "owned@fixture.test",
    password: "owned-not-a-real-secret",
  };

  // Maintenance mode blocks writes (503)
  maintenance = true;
  expect(await call("createAccount", account)).toMatchObject({ ok: false, status: 503 });
  expect(await call("trashTicket", targetID)).toMatchObject({ ok: false, status: 503 });
  expect(effects.filter((e) => e.method !== "list-projects")).toEqual([]);

  // Zod validator rejects forged/malformed args (400)
  maintenance = false;
  for (const [name, data] of [
    ["createAccount", { ...account, actorID: targetID }],
    ["removeProjectMember", { projectId: "not-a-uuid", id: targetID }],
    ["trashTicket", "not-a-uuid"],
  ] as Array<[string, unknown]>) {
    expect(await call(name, data)).toMatchObject({ ok: false, status: 400 });
  }
  expect(effects.filter((e) => e.method !== "list-projects")).toEqual([]);

  // Valid writes bind authenticated actor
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

  // Unauthenticated session rejected (401)
  authenticated = false;
  const res = await endpoint(await kabiroFunctionRequest(origin, "getPlanningProjects", undefined));
  const unauth = await decodeResponse(res);
  expect(unauth).toMatchObject({ ok: false, status: 401 });
});

test("compiled endpoint rejects cross-origin CSRF POSTs and maps CommandError statuses", async () => {
  const origin = "https://kabiro.test";
  const actor = uid();
  const endpoint = await compiledKabiroEndpoint({
    origin,
    session: async () => ({ user: { id: actor } }),
    maintenance: async () => false,
    services: {
      tickets: {
        trash: async () => {
          throw new CommandError("not-found", "Ticket not found");
        },
      },
    } as unknown as KabiroServices,
  });

  const forged = await kabiroFunctionRequest(origin, "trashTicket", uid());
  forged.headers.set("origin", "https://evil.example");
  expect((await endpoint(forged)).status).toBe(403);

  const missing = await decodeResponse(
    await endpoint(await kabiroFunctionRequest(origin, "trashTicket", uid())),
  );
  expect(missing).toMatchObject({ ok: false, status: 404 });
});
