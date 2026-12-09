import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { agentViewSchema } from "../../apps/kabiro/src/agents/agent/contracts";
import { createAgentService } from "../../apps/kabiro/src/agents/agent/service";
import { streamConversation } from "../../apps/kabiro/src/agents/conversations/client";
import type { ConversationView } from "../../apps/kabiro/src/agents/orchestrator/contracts";
import { createConversationService } from "../../apps/kabiro/src/agents/orchestrator/service";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { createServerFunctionEndpoint } from "../../apps/kabiro/src/platform/server-functions/endpoint";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import {
  callKabiroFunction,
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { planningDesign } from "../fixtures/technical-planning";

const uid = () => crypto.randomUUID();

async function startCompiledServer(
  services: Partial<KabiroServices>,
  session: () => Promise<{ user: { id: string } } | null>,
) {
  let endpoint: Awaited<ReturnType<typeof compiledKabiroEndpoint>>;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 180,
    fetch: (request) => endpoint(request),
  });
  endpoint = await compiledKabiroEndpoint({
    origin: server.url.origin,
    services: services as unknown as KabiroServices,
    session,
    maintenance: async () => false,
    requireFresh: async () => {},
  });
  return server;
}

describe("compiled Access and Ticket server functions", () => {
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

  test("compiled Ticket and Project commands validate exact input, bind the actor and detach cancellation without replay", async () => {
    const [origin, actor, ticket, revision, change] = [
      "https://owned-tickets.test",
      uid(),
      uid(),
      uid(),
      uid(),
    ];
    const effects: unknown[][] = [];
    const [admitted, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let maintenance = true;
    let authenticated = true;
    let allowed = true;
    const record =
      <T extends unknown[], R>(tag: string, result: (...args: T) => R, check = true) =>
      async (...args: T) => {
        if (check && !allowed) throw new CommandError("not-found", "Ticket not found");
        effects.push([tag, ...args]);
        return result(...args);
      };
    const input = {
      commandId: uid(),
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
      title: "Owned intent",
      description: "Keep exact human text",
      requirement: { summary: "A partial manual document", acceptanceCriteria: [], nonGoals: [] },
    };
    const implementation = {
      commandId: uid(),
      revisionId: revision,
      codingReasoning: "high" as const,
      technicalDesignRevisionId: uid(),
    };
    const technicalInput = {
      commandId: uid(),
      expectedRevisionId: uid(),
      content: planningDesign,
    };
    const project = {
      name: "Owned Project",
      slug: "owned-project",
      repositoryUrl: "https://forge.test/kabiro/owned.git",
      defaultBranch: "release",
      actorTemplatePath: ".kabiro/actor-template.json",
    };
    const endpoint = await compiledKabiroEndpoint({
      origin,
      session: async () => (authenticated ? { user: { id: actor } } : null),
      maintenance: async () => maintenance,
      requireFresh: async () => {
        throw new Error("These commands do not change protected credentials");
      },
      services: {
        tickets: {
          detail: record("detail", () => ({ ticket: { id: ticket } })),
          save: record("save", () => ({
            id: input.commandId,
            ticketVersion: 2,
            requirementRevisionId: null,
          })),
          saveTechnicalDesign: record(
            "save-technical-design",
            (...args: Parameters<KabiroServices["tickets"]["saveTechnicalDesign"]>) => ({
              id: args[2].commandId,
            }),
          ),
          followUp: record(
            "follow-up",
            (...args: Parameters<KabiroServices["tickets"]["followUp"]>) => ({
              ticketId: args[2].commandId,
            }),
          ),
          trash: record("trash", () => undefined),
          restore: record("restore", () => undefined),
          async implement(...args: Parameters<KabiroServices["tickets"]["implement"]>) {
            if (!allowed) throw new CommandError("not-found", "Ticket not found");
            effects.push(["implement", ...args]);
            admitted.resolve();
            await released.promise;
            return { id: change };
          },
        },
        projects: {
          list: record("list-projects", () => ({ projects: [] }), false),
          register: record("register", () => ({ id: uid(), ...project }), false),
        },
      } as unknown as KabiroServices,
    });
    const call = async (name: string, args: unknown[]) =>
      decodeResponse(await endpoint(await kabiroFunctionRequest(origin, name, args)));
    const writes: Array<[string, unknown[]]> = [
      ["saveTicketDocument", [ticket, input]],
      ["saveTicketTechnicalDesign", [ticket, technicalInput]],
      [
        "createTicketFollowUp",
        [ticket, { commandId: uid(), expectedDocumentId: null, requirementRevisionId: revision }],
      ],
      ["trashTicket", [ticket]],
      ["restoreTicket", [ticket, 2]],
      ["implementTicket", [ticket, implementation]],
      ["registerProject", [project]],
    ];
    for (const [name, args] of writes)
      expect(await call(name, args)).toMatchObject({ ok: false, status: 503 });
    expect(effects).toEqual([]);
    maintenance = false;
    for (const [name, args] of [
      ["getTicketDetail", ["bad-id"]],
      ["saveTicketDocument", [ticket, { ...input, expectedVersion: 0 }]],
      ["saveTicketDocument", [ticket, { ...input, createdBy: uid() }]],
      [
        "saveTicketTechnicalDesign",
        [
          ticket,
          {
            ...technicalInput,
            content: {
              ...planningDesign,
              diagrams: [
                {
                  title: "Denied",
                  description: "External include",
                  source: "@startuml\n!include secret\n@enduml",
                },
              ],
            },
          },
        ],
      ],
      ["createTicketFollowUp", [ticket, { commandId: "bad-id" }]],
      ["trashTicket", ["bad-id"]],
      ["restoreTicket", [ticket, -1]],
      ["implementTicket", [ticket, { ...implementation, codingReasoning: "low" }]],
      ["registerProject", [{ ...project, slug: "../bad" }]],
    ] as Array<[string, unknown[]]>) {
      expect(await call(name, args)).toMatchObject({ ok: false, status: 400 });
    }
    expect(effects).toEqual([]);
    allowed = false;
    for (const [name, args] of [
      ["getTicketDetail", [ticket]],
      ["saveTicketDocument", [ticket, input]],
      ["saveTicketTechnicalDesign", [ticket, technicalInput]],
    ] as Array<[string, unknown[]]>) {
      expect(await call(name, args)).toMatchObject({ ok: false, status: 404 });
    }
    allowed = true;
    expect(await call("getTicketDetail", [ticket])).toMatchObject({ ok: true });
    for (const [name, args] of writes.filter(([n]) => n !== "implementTicket"))
      expect(await call(name, args)).toMatchObject({ ok: true });
    expect(await call("getProjects", [])).toMatchObject({ ok: true, value: { projects: [] } });
    expect(effects).toContainEqual(["save", actor, ticket, input]);
    expect(effects).toContainEqual(["save-technical-design", actor, ticket, technicalInput]);
    expect(effects).toContainEqual(["restore", actor, ticket, 2]);
    expect(effects).toContainEqual(["register", actor, project]);
    for (const removed of [
      "createRequirementRevision",
      "approveRequirementRevision",
      "startTicketChange",
    ]) {
      await expect(kabiroFunctionRequest(origin, removed, [])).rejects.toThrow(
        `Compiled Kabiro function is missing: ${removed}`,
      );
    }
    const cancellation = new AbortController();
    const pending = endpoint(
      await kabiroFunctionRequest(
        origin,
        "implementTicket",
        [ticket, implementation],
        {},
        cancellation.signal,
      ),
    );
    void pending.catch(() => {});
    await admitted.promise;
    cancellation.abort();
    released.resolve();
    await pending.catch(() => undefined);
    expect(effects.filter(([kind]) => kind === "implement")).toEqual([
      ["implement", actor, ticket, implementation],
    ]);
    authenticated = false;
    expect(
      (await endpoint(await kabiroFunctionRequest(origin, "getTicketDetail", [ticket]))).status,
    ).toBe(401);
  });
});

describe("compiled CSRF and server-function streams", () => {
  test("native CSRF accepts only the configured canonical origin across proxy Fetch Metadata", async () => {
    const [origin, actor, change] = ["https://owned-canonical-kabiro.test", uid(), uid()];
    let reads = 0;
    const value = agentViewSchema.parse({
      state: "idle",
      messages: [],
      messagesAvailable: true,
      sessionAvailable: false,
      runtimeConnected: false,
      stopPending: false,
      stopId: null,
    });
    const endpoint = await compiledKabiroEndpoint({
      origin,
      services: {
        agent: {
          get: async () => {
            reads++;
            return value;
          },
        },
      } as unknown as KabiroServices,
      session: async () => ({ user: { id: actor } }),
      maintenance: async () => false,
      requireFresh: async () => {},
    });
    for (const site of ["same-site", "cross-site"]) {
      const res = await endpoint(
        await kabiroFunctionRequest(origin, "getAgentView", [change], { "sec-fetch-site": site }),
      );
      expect(await decodeResponse(res)).toMatchObject({ ok: true });
    }
    for (const headers of [
      { origin: "https://foreign.test", "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "none" },
    ]) {
      expect(
        (await endpoint(await kabiroFunctionRequest(origin, "getAgentView", [change], headers)))
          .status,
      ).toBe(403);
    }
    expect(reads).toBe(2);
  });

  test("compiled Project message streams admit once before provisional text and finish after the browser disconnects", async () => {
    const [actor, project, turn, command] = [uid(), uid(), uid(), uid()];
    const [release, finished, text, admitted] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<string>(),
      Promise.withResolvers<void>(),
    ];
    let starts = 0;
    let authenticated = true;
    const result: ConversationView = {
      id: uid(),
      projectId: project,
      mode: "plan",
      version: 1,
      contextId: null,
      activeCodingContextId: null,
      isActiveCoding: false,
      contexts: [],
      codingHistory: null,
      entries: [],
    };
    const unused = async () => {
      throw new Error("Not used");
    };
    const conversations = createConversationService({
      access: {
        requireProject: async (userID, projectID) => {
          expect([userID, projectID]).toEqual([actor, project]);
        },
      },
      controller: {
        get: async () => result as never,
        newConversation: unused,
        answer: unused,
        confirmEpic: unused,
        observe: unused,
        stop: unused,
        async message(
          projectID,
          ticketID,
          message,
          userID,
          commandID,
          intent,
          observer,
          contextID,
        ) {
          expect([projectID, ticketID, message, userID, commandID, intent, contextID]).toEqual([
            project,
            undefined,
            "Retain my message",
            actor,
            command,
            undefined,
            undefined,
          ]);
          starts++;
          observer?.admitted(turn);
          observer?.answerText(turn, "Grüße before completion");
          await release.promise;
          finished.resolve();
          return result as never;
        },
      },
    });
    const server = await startCompiledServer({ conversations }, async () =>
      authenticated ? { user: { id: actor } } : null,
    );
    const abort = new AbortController();
    const pending = streamConversation(
      async (signal) =>
        serverCall(
          callKabiroFunction(
            server.url.origin,
            "sendConversationMessage",
            [project, { commandId: command, text: "Retain my message" }],
            {},
            signal,
          ),
        ),
      { signal: abort.signal },
      (event) => {
        if (event.type === "admitted") admitted.resolve();
        if (event.type === "answer") text.resolve(event.text);
      },
    );
    void pending.catch(() => {});
    try {
      await admitted.promise;
      expect(
        await Promise.race([
          text.promise,
          Bun.sleep(500).then(() => {
            throw new Error("Admission arrived but the first answer was lost before completion");
          }),
        ]),
      ).toBe("Grüße before completion");
      expect(starts).toBe(1);
      abort.abort();
      await expect(pending).rejects.toThrow();
      release.resolve();
      await finished.promise;
      expect(starts).toBe(1);
      authenticated = false;
      expect(
        (
          await fetch(
            await kabiroFunctionRequest(server.url.origin, "sendConversationMessage", [
              project,
              { commandId: command, text: "Retain my message" },
            ]),
          )
        ).status,
      ).toBe(401);
    } finally {
      abort.abort();
      release.resolve();
      await pending.catch(() => {});
      await server.stop(true);
    }
  }, 15_000);

  test("compiled Coding observations recheck current sessions and membership, reconnect by reading and never invoke commands", async () => {
    const [actor, change, project] = [uid(), uid(), uid()];
    let authenticated = true;
    let membership = true;
    let developer = true;
    let subscriptions = 0;
    let detached = 0;
    let commands = 0;
    let reads = 0;
    let notify = () => {};
    const snapshot = () =>
      agentViewSchema.parse({
        state: "working",
        messagesAvailable: true,
        sessionAvailable: true,
        runtimeConnected: true,
        stopPending: false,
        stopId: null,
        messages: [
          {
            id: "file-tool",
            role: "tool",
            text: "Read file",
            at: 1,
            activity: {
              name: "read",
              status: "completed",
              navigation: { path: "private/source.ts" },
            },
          },
        ],
      });
    const unused = async () => {
      commands++;
      throw new Error("Read must not invoke a command");
    };
    const agent = createAgentService({
      access: {
        async requireChange(userID, changeID) {
          expect([userID, changeID]).toEqual([actor, change]);
          if (!membership) throw new CommandError("not-found", "Change not found");
          return project;
        },
        canDevelop: async () => developer,
        requireDevelopment: unused,
      },
      controller: {
        get: async () => {
          reads++;
          return snapshot() as never;
        },
        start: unused,
        stop: unused,
        recheckStop: unused,
        newConversation: unused,
        prompt: unused,
        subscribeActivity(_id, wake) {
          subscriptions++;
          notify = wake;
          return () => {
            detached++;
          };
        },
      },
    });
    const server = await startCompiledServer({ agent }, async () =>
      authenticated ? { user: { id: actor } } : null,
    );
    const [first, second] = [new AbortController(), new AbortController()];
    const waitDetached = async (target: number) => {
      for (let i = 0; i < 50 && detached !== target; i++) await Bun.sleep(10);
      expect(detached).toBe(target);
    };
    try {
      const open = async (signal: AbortSignal) =>
        serverCall(callKabiroFunction(server.url.origin, "getAgentActivity", [change], {}, signal));
      const reader = (await open(first.signal)).getReader();
      expect((await reader.read()).value).toMatchObject({
        type: "snapshot",
        view: { messages: [{ activity: { navigation: { path: "private/source.ts" } } }] },
      });
      first.abort();
      await reader.cancel().catch(() => {});
      await waitDetached(1);
      developer = false;
      const reconnected = (await open(second.signal)).getReader();
      expect(JSON.stringify((await reconnected.read()).value)).not.toContain("private/source.ts");
      expect(subscriptions).toBe(2);
      authenticated = false;
      notify();
      await expect(reconnected.read()).rejects.toThrow();
      await waitDetached(2);
      authenticated = true;
      membership = false;
      expect(
        await callKabiroFunction(server.url.origin, "getAgentActivity", [change]),
      ).toMatchObject({
        ok: false,
        status: 404,
      });
      expect(reads).toBe(2);
      expect(commands).toBe(0);
    } finally {
      first.abort();
      second.abort();
      await server.stop(true);
    }
  }, 15_000);
});
