import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { monitoringView } from "#domain/monitoring";
import { mcpLibraryView } from "#domain/skills-and-mcp";
import { agentViewSchema } from "../../apps/kabiro/src/agents/agent/contracts";
import { createAgentService } from "../../apps/kabiro/src/agents/agent/service";
import { streamConversation } from "../../apps/kabiro/src/agents/conversations/client";
import type { ConversationView } from "../../apps/kabiro/src/agents/orchestrator/contracts";
import { createConversationService } from "../../apps/kabiro/src/agents/orchestrator/service";
import {
  createMCPConnections,
  createMCPService,
} from "../../apps/kabiro/src/integrations/mcp/connections";
import {
  createMonitoringController,
  createMonitoringService,
} from "../../apps/kabiro/src/integrations/monitoring/controller";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import {
  seedMember,
  seedProjectGraph,
  seedUser,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  callKabiroFunction,
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { planningDesign } from "../fixtures/technical-planning";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();

function withCompiledServer<T>(
  services: Partial<KabiroServices>,
  session: () => Promise<{ user: { id: string } } | null>,
  run: (origin: string) => Promise<T>,
) {
  let endpoint: Awaited<ReturnType<typeof compiledKabiroEndpoint>>;
  return withMockHttpServer(
    (request) => endpoint(request),
    async ({ url }) => {
      endpoint = await compiledKabiroEndpoint({
        origin: url,
        services: services as unknown as KabiroServices,
        session,
        maintenance: async () => false,
        requireFresh: async () => {},
      });
      return run(url);
    },
    { idleTimeout: 180 },
  );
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
    let fresh = false,
      maintenance = false;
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
    const endpoint = await compiledKabiroEndpoint({
      origin,
      services: services as unknown as KabiroServices,
      session: async () => ({ user: { id: actorID } }),
      maintenance: async () => maintenance,
      requireFresh: async () => {
        if (!fresh) throw new Error("Stale fixture session");
      },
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
    ] as Array<[string, unknown[]]>)
      expect(await call(name, args)).toMatchObject({ ok: false, status: 400 });
    expect(effects).toEqual([]);
    for (const [name, args] of commands)
      expect(await call(name, args)).toMatchObject(
        name.includes("Identity") ? { ok: false, status: 409 } : { ok: true },
      );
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
    let maintenance = true,
      authenticated = true,
      allowed = true;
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
        planning: { listProjects: record("list-projects", () => ({ projects: [] }), false) },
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
    ] as Array<[string, unknown[]]>)
      expect(await call(name, args)).toMatchObject({ ok: false, status: 400 });
    expect(effects).toEqual([]);
    allowed = false;
    for (const [name, args] of [
      ["getTicketDetail", [ticket]],
      ["saveTicketDocument", [ticket, input]],
      ["saveTicketTechnicalDesign", [ticket, technicalInput]],
    ] as Array<[string, unknown[]]>)
      expect(await call(name, args)).toMatchObject({ ok: false, status: 404 });
    allowed = true;
    expect(await call("getTicketDetail", [ticket])).toMatchObject({ ok: true });
    for (const [name, args] of writes.filter(([n]) => n !== "implementTicket"))
      expect(await call(name, args)).toMatchObject({ ok: true });
    expect(await call("getPlanningProjects", [])).toMatchObject({
      ok: true,
      value: { projects: [] },
    });
    expect(effects).toContainEqual(["save", actor, ticket, input]);
    expect(effects).toContainEqual(["save-technical-design", actor, ticket, technicalInput]);
    expect(effects).toContainEqual(["restore", actor, ticket, 2]);
    for (const removed of [
      "createRequirementRevision",
      "approveRequirementRevision",
      "startTicketChange",
    ])
      await expect(kabiroFunctionRequest(origin, removed, [])).rejects.toThrow(
        `Compiled Kabiro function is missing: ${removed}`,
      );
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
    for (const site of ["same-site", "cross-site"])
      expect(
        await decodeResponse(
          await endpoint(
            await kabiroFunctionRequest(origin, "getAgentView", [change], {
              "sec-fetch-site": site,
            }),
          ),
        ),
      ).toMatchObject({ ok: true });
    for (const headers of [
      { origin: "https://foreign.test", "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "none" },
    ])
      expect(
        (await endpoint(await kabiroFunctionRequest(origin, "getAgentView", [change], headers)))
          .status,
      ).toBe(403);
    expect(reads).toBe(2);
  });

  test("compiled Project message streams admit once before provisional text and finish after the browser disconnects", () => {
    const [actor, project, turn, command] = [uid(), uid(), uid(), uid()];
    const [release, finished, text, admitted] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<string>(),
      Promise.withResolvers<void>(),
    ];
    let starts = 0,
      authenticated = true;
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
        requireProject: async (userID, projectID) =>
          void expect([userID, projectID]).toEqual([actor, project]),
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
    return withCompiledServer(
      { conversations },
      async () => (authenticated ? { user: { id: actor } } : null),
      async (origin) => {
        const abort = new AbortController();
        const pending = streamConversation(
          (signal) =>
            serverCall(
              callKabiroFunction(
                origin,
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
                throw new Error(
                  "Admission arrived but the first answer was lost before completion",
                );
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
                await kabiroFunctionRequest(origin, "sendConversationMessage", [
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
        }
      },
    );
  }, 15_000);

  test("compiled Coding observations recheck current sessions and membership, reconnect by reading and never invoke commands", () => {
    const [actor, change, project] = [uid(), uid(), uid()];
    let authenticated = true,
      membership = true,
      developer = true,
      subscriptions = 0,
      detached = 0,
      commands = 0,
      reads = 0;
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
        newConversation: unused,
        prompt: unused,
        subscribeActivity(_id, wake) {
          subscriptions++;
          notify = wake;
          return () => void detached++;
        },
      },
    });
    return withCompiledServer(
      { agent },
      async () => (authenticated ? { user: { id: actor } } : null),
      async (origin) => {
        const [first, second] = [new AbortController(), new AbortController()];
        const waitDetached = async (target: number) => {
          for (let i = 0; i < 50 && detached !== target; i++) await Bun.sleep(10);
          expect(detached).toBe(target);
        };
        try {
          const open = (signal: AbortSignal) =>
            serverCall(callKabiroFunction(origin, "getAgentActivity", [change], {}, signal));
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
          expect(JSON.stringify((await reconnected.read()).value)).not.toContain(
            "private/source.ts",
          );
          expect(subscriptions).toBe(2);
          authenticated = false;
          notify();
          await expect(reconnected.read()).rejects.toThrow();
          await waitDetached(2);
          authenticated = true;
          membership = false;
          expect(await callKabiroFunction(origin, "getAgentActivity", [change])).toMatchObject({
            ok: false,
            status: 404,
          });
          expect([reads, commands]).toEqual([2, 0]);
        } finally {
          first.abort();
          second.abort();
        }
      },
    );
  }, 15_000);
});

describe("compiled MCP and Monitoring SQL authority", () => {
  test(
    "compiled MCP and Input commands enforce current SQL authority, exact revisions, CAS and no inference on settings changes",
    () =>
      withOwnedResource(kabiroProcess, async (owned) => {
        const database = owned.connect();
        const sql = database.client;
        try {
          const [libraryID, revisionID, inputID, epoch] = [uid(), uid(), uid(), uid()];
          const { userId: manager, projectId: project } = await seedProjectGraph(sql, {
            userName: "Owned native SQL account",
            projectName: "Owned native SQL Project",
            admin: true,
            membership: false,
          });
          const member = await seedUser(sql, { name: "Owned native SQL account" });
          const outsider = await seedUser(sql, { name: "Owned native SQL account" });
          await seedMember(sql, project, member, {
            role: "product-contributor",
            manageProject: false,
            updatedBy: manager,
          });

          const origin = "https://kabiro.test";
          const wake: string[] = [];
          const connections = createMCPConnections(
            database,
            {
              configured: false,
              read: async () => undefined,
              create: async () => {
                throw new Error("This SQL proof performs no credential exchange");
              },
            },
            "owned-native-sql-key",
            origin,
          );
          const monitoring = createMonitoringController(
            database,
            "owned-native-input-key",
            origin,
            (id) => wake.push(id),
          );
          const actors: readonly string[] = [manager, member, outsider];
          const endpoint = await compiledKabiroEndpoint({
            origin,
            services: {
              mcp: createMCPService(connections),
              monitoring: createMonitoringService(monitoring),
            } as KabiroServices,
            session: async (request) => {
              const actor = request.headers.get("x-owned-sql-actor");
              return actor && actors.includes(actor) ? { user: { id: actor } } : null;
            },
            maintenance: async () => false,
            requireFresh: async () => {},
          });
          const call = async (actor: string, name: string, args: unknown[]) =>
            fixtureValue(
              await decodeResponse<ServerResult<unknown>>(
                await endpoint(
                  await kabiroFunctionRequest(origin, name, args, { "x-owned-sql-actor": actor }),
                ),
              ),
              "Compiled SQL command result",
            );
          const ok = (actor: string, name: string, args: unknown[]) =>
            serverCall(call(actor, name, args));
          const definition = {
            libraryId: libraryID,
            revisionId: revisionID,
            expectedRevision: 0,
            scope: "personal",
            content: {
              name: "Owned SQL source",
              description: "Read approved context",
              endpoint: "https://source.example/mcp",
              provider: "custom",
              authentication: "none",
              roles: ["planning", "build"],
            },
          };

          expect(await call(member, "saveMCPDefinition", [definition])).toMatchObject({ ok: true });
          expect(await call(member, "saveMCPDefinition", [definition])).toMatchObject({ ok: true });
          expect(
            await call(member, "saveMCPDefinition", [{ ...definition, scope: "system" }]),
          ).toMatchObject({ ok: false, status: 403 });
          expect(mcpLibraryView.parse(await ok(outsider, "getMCPLibrary", [])).entries).toEqual([]);
          expect(
            await call(member, "saveMCPDefinition", [
              {
                ...definition,
                content: { ...definition.content, name: "Changed exact command" },
              },
            ]),
          ).toMatchObject({ ok: false, status: 409 });

          const [sharedID, sharedRevision] = [uid(), uid()];
          await ok(manager, "saveMCPDefinition", [
            { ...definition, libraryId: sharedID, revisionId: sharedRevision, scope: "system" },
          ]);
          const tools = [
            {
              name: "read_issue",
              description: "Read context",
              inputSchema: { type: "object" },
              digest: "a".repeat(64),
              readOnlyHint: true,
            },
            {
              name: "delete_issue",
              description: "Never approved",
              inputSchema: { type: "object" },
              digest: "b".repeat(64),
              readOnlyHint: false,
            },
          ];
          await sql`UPDATE kabiro.library_item
          SET connection_revision_id=${sharedRevision},connection_state='ready',connection_version=1,
              credential_epoch=${epoch},tools=${JSON.stringify(tools)}::jsonb,authorized_by=${manager}
          WHERE kind='mcp' AND id=${sharedID}`;
          const review = {
            expectedVersion: 1,
            tools: [{ name: "read_issue", digest: fixtureValue(tools[0], "tools[0]").digest }],
          };
          expect(await call(member, "reviewMCPAccess", [sharedID, review])).toMatchObject({
            ok: false,
            status: 403,
          });
          expect(
            await call(manager, "reviewMCPAccess", [
              sharedID,
              { ...review, tools: [{ name: "read_issue", digest: "wrong" }] },
            ]),
          ).toMatchObject({ ok: false, status: 409 });
          await ok(manager, "reviewMCPAccess", [sharedID, review]);
          const grant = { projectId: project, enabled: true, expectedVersion: 2 };
          expect(await call(member, "grantMCPProject", [sharedID, grant])).toMatchObject({
            ok: false,
            status: 403,
          });
          await ok(manager, "grantMCPProject", [sharedID, grant]);
          const choices = {
            libraryId: sharedID,
            revisionId: sharedRevision,
            scope: "personal",
            projectId: project,
            role: "planning",
            state: "enable",
            expectedVersion: 0,
          };
          await ok(member, "saveMCPChoice", [choices]);
          expect(await call(member, "saveMCPChoice", [choices])).toMatchObject({
            ok: false,
            status: 409,
          });
          const save = {
            id: inputID,
            commandId: uid(),
            expectedVersion: 0,
            name: "Owned Input",
            enabled: true,
            connectionIds: [sharedID],
          };
          expect(await call(member, "saveProjectMonitoring", [project, save])).toMatchObject({
            ok: false,
            status: 403,
          });
          const created = z
            .object({ url: z.url() })
            .parse(await ok(manager, "saveProjectMonitoring", [project, save]));
          for (const payload of [save, { ...save, name: "Changed command" }])
            expect(await call(manager, "saveProjectMonitoring", [project, payload])).toMatchObject({
              ok: false,
              status: 409,
            });
          expect(await call(outsider, "getProjectMonitoring", [project])).toMatchObject({
            ok: false,
            status: 404,
          });
          const disable = { commandId: uid(), expectedVersion: 1 };
          await ok(manager, "disableProjectMonitoring", [project, inputID, disable]);
          expect(
            await call(manager, "disableProjectMonitoring", [project, inputID, disable]),
          ).toMatchObject({ ok: false, status: 409 });
          const rotation = { commandId: uid(), expectedVersion: 2 };
          const rotated = z
            .object({ url: z.url() })
            .parse(await ok(manager, "rotateProjectMonitoring", [project, inputID, rotation]));
          expect(rotated.url).not.toBe(created.url);
          expect(
            await call(manager, "rotateProjectMonitoring", [project, inputID, rotation]),
          ).toMatchObject({ ok: false, status: 409 });
          const view = monitoringView.parse(await ok(manager, "getProjectMonitoring", [project]));
          expect(view.hooks).toMatchObject([{ id: inputID, enabled: false, version: 3 }]);
          expect(JSON.stringify(view)).not.toContain(
            new URL(rotated.url).pathname.split("/").at(-1),
          );
          await ok(manager, "disconnectMCP", [sharedID]);
          const current = mcpLibraryView.parse(await ok(manager, "getMCPLibrary", [project]));
          expect(current.entries.find((e) => e.id === sharedID)?.connection).toMatchObject({
            state: "revoked",
            allowedTools: [],
          });
          await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${member}`;
          expect(await call(member, "getMCPLibrary", [project])).toMatchObject({
            ok: false,
            status: 403,
          });
          const [counts] = await sql`SELECT
          (SELECT count(*)::int FROM kabiro.agent_turn WHERE project_id=${project}) AS turns`;
          expect(counts).toMatchObject({ turns: 0 });
          expect(wake).toEqual([]);
        } finally {
          await sql.end();
        }
      }),
    60_000,
  );
});
