import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { createServerFunctionEndpoint } from "../../apps/kabiro/src/platform/server-functions/endpoint";
import {
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

const uid = () => crypto.randomUUID();

test("compiled Access commands bind actors, retain Fresh Auth and maintenance, and reject forged account/membership inputs", async () => {
  const [origin, actorID, projectID, targetID, commandID] = [
    "https://kabiro.test",
    uid(),
    uid(),
    uid(),
    uid(),
  ];
  let fresh = false;
  let maintenance = false;
  const effects: Array<{ method: string; args: unknown[] }> = [];
  const entry: typeof import("../../apps/kabiro/src/start-server") = await import(
    pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href
  );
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
      setAccountAccess: async (...args) => observe("access", args),
      endAccountSessions: async (...args) => observe("end-account-sessions", args),
      endOwnSessions: async (...args) => observe("end-own-sessions", args),
      setMember: async (...args) => {
        observe("membership", args);
        return { userId: targetID, role: args[2].role, manageProject: args[2].manageProject };
      },
      removeMember: async (...args) => observe("remove-member", args),
      saveIdentity: async (...args) => {
        observe("identity", args);
        throw new CommandError("conflict", "Sign-in save identity was reused");
      },
      activateIdentity: async (...args) => {
        observe("activate", args);
        throw new CommandError("conflict", "Sign-in setup is not ready");
      },
    },
  } satisfies { [K in keyof KabiroServices]?: Partial<KabiroServices[K]> };
  const endpoint = createServerFunctionEndpoint({
    origin,
    services: services as unknown as KabiroServices,
    session: async () => ({ user: { id: actorID } }),
    maintenance: async () => maintenance,
    requireFresh: async () => {
      if (!fresh) throw new Error("Stale fixture session");
    },
    handle: async (request, options) => entry.default.fetch(request, options),
  });
  const call = async (name: string, args: unknown[]) =>
    decodeResponse(await endpoint(await kabiroFunctionRequest(origin, name, args)));
  expect(await call("getAuthenticationState", [])).toMatchObject({
    ok: true,
    value: { fresh: false },
  });
  const account = {
    name: "Owned account",
    email: "owned@fixture.test",
    password: "owned-not-a-real-secret",
  };
  const identity = { commandID, version: 0, configuration: { mode: "local", sessionDays: 7 } };
  const commands: Array<[string, unknown[]]> = [
    ["createAccount", [account]],
    ["setAccountAccess", [targetID, true]],
    ["endAccountSessions", [targetID]],
    ["endOwnSessions", []],
    ["saveProjectMember", [projectID, { email: account.email, role: "developer" }]],
    ["removeProjectMember", [projectID, targetID]],
    ["saveIdentityConfiguration", [identity]],
    ["activateIdentityConfiguration", [commandID]],
  ];
  for (const [name, args] of commands)
    expect(await call(name, args)).toMatchObject({ ok: false, status: 403 });
  expect(effects).toEqual([]);
  fresh = true;
  maintenance = true;
  for (const [name, args] of commands)
    expect(await call(name, args)).toMatchObject({ ok: false, status: 503 });
  expect(effects).toEqual([]);
  maintenance = false;
  for (const [name, args] of [
    ["createAccount", [{ ...account, actorID: targetID }]],
    [
      "saveProjectMember",
      [projectID, { email: account.email, role: "developer", userID: targetID }],
    ],
    ["setAccountAccess", [targetID, "true"]],
    ["removeProjectMember", ["not-a-project", targetID]],
  ] as Array<[string, unknown[]]>) {
    expect(await call(name, args)).toMatchObject({ ok: false, status: 400 });
  }
  expect(effects).toEqual([]);
  for (const [name, args] of commands) {
    expect(await call(name, args)).toMatchObject(
      name.includes("Identity") ? { ok: false, status: 409 } : { ok: true },
    );
  }
  expect(effects.map((e) => e.args[0])).toEqual(commands.map(() => actorID));
  expect(effects.find((e) => e.method === "membership")?.args).toEqual([
    actorID,
    projectID,
    { email: account.email, role: "developer", manageProject: false },
  ]);
  expect(effects.find((e) => e.method === "end-own-sessions")?.args).toEqual([actorID]);
});
