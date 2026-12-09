import { expect, test } from "bun:test";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { planningDesign } from "../fixtures/technical-planning";

const uid = () => crypto.randomUUID();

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
