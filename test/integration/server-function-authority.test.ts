import { expect, test } from "bun:test";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { uid } from "../fixtures/integration-helpers";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

test("compiled server functions enforce auth, maintenance, Zod validation, CSRF, actor binding, and CommandError statuses", async () => {
  const [origin, actorID, projectID, targetID] = ["https://kabiro.test", uid(), uid(), uid()];
  let [authenticated, maintenance, throwNotFound] = [true, false, false];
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

  const endpoint = await compiledKabiroEndpoint({
    origin,
    services: services as unknown as KabiroServices,
    session: async () => (authenticated ? { user: { id: actorID } } : null),
    maintenance: async () => maintenance,
  });
  const call = async (name: string, data?: unknown) =>
    decodeResponse(await endpoint(await kabiroFunctionRequest(origin, name, data)));

  expect(await call("getPlanningProjects", undefined)).toMatchObject({ ok: true });
  const account = {
    name: "Owned account",
    email: "owned@fixture.test",
    password: "owned-not-a-real-secret",
  };

  // Maintenance mode blocks writes (503).
  maintenance = true;
  expect(await call("createAccount", account)).toMatchObject({ ok: false, status: 503 });
  expect(await call("trashTicket", targetID)).toMatchObject({ ok: false, status: 503 });

  // Zod validator rejects forged/malformed args (400).
  maintenance = false;
  for (const [name, data] of [
    ["createAccount", { ...account, actorID: targetID }],
    ["trashTicket", "not-a-uuid"],
  ] as Array<[string, unknown]>)
    expect(await call(name, data)).toMatchObject({ ok: false, status: 400 });
  expect(effects.filter((e) => e.method !== "list-projects")).toEqual([]);

  // Valid writes bind authenticated actor.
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

  // Cross-origin CSRF POST rejected (403); CommandError maps to 404; unauthenticated rejected (401).
  const forged = await kabiroFunctionRequest(origin, "trashTicket", uid());
  forged.headers.set("origin", "https://evil.example");
  expect((await endpoint(forged)).status).toBe(403);

  throwNotFound = true;
  expect(await call("trashTicket", uid())).toMatchObject({ ok: false, status: 404 });

  authenticated = false;
  expect(await call("getPlanningProjects", undefined)).toMatchObject({ ok: false, status: 401 });
});
