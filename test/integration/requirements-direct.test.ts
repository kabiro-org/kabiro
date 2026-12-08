import { expect, test } from "bun:test";
import { zeroDrizzle } from "@rocicorp/zero/server/adapters/drizzle";
import { zeroSchema } from "#zero-schema";
import { zeroServerMutators } from "#zero-schema/server";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/project-agent/controller";
import { fixture } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/env-forge-client";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

test.each([false, true])(
  "a contributor commissions manual Requirements from Ideas=%s without planning AI",
  async (idea) => {
    const host = await kabiroProcess();
    const database = host.connect();
    const keys = [
      "KABIRO_FORGEJO_API_URL",
      "KABIRO_FORGEJO_TOKEN",
      "KABIRO_FORGEJO_OWNER",
    ] as const;
    const previous = keys.map((key) => [key, process.env[key]] as const);
    const branches = new Set(["main"]);
    const head = "a".repeat(40);
    let creates = 0;
    const ready: string[] = [];
    const forge = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/api/v1/repos/owned/manual")
          return Response.json({
            owner: { login: "owned" },
            name: "manual",
            default_branch: "main",
          });
        if (path.endsWith("/branches") && request.method === "POST") {
          const body = (await request.json()) as { new_branch_name: string };
          creates++;
          branches.add(body.new_branch_name);
          return Response.json({ name: body.new_branch_name, commit: { id: head } });
        }
        const branch = decodeURIComponent(path.split("/branches/")[1] ?? "");
        return branches.has(branch)
          ? Response.json({ name: branch, commit: { id: head } })
          : new Response(null, { status: 404 });
      },
    });
    try {
      const owned = await fixture(undefined, undefined, database);
      await database.client`UPDATE kabiro.project_membership SET role='product-contributor'
      WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
      await database.client`UPDATE kabiro.project SET repository_url=${`http://127.0.0.1:${forge.port}/owned/manual.git`} WHERE id=${owned.projectID}`;
      const planning = createProjectAgentController(database);
      const zero = zeroDrizzle(zeroSchema, database.db);
      const ticketID = crypto.randomUUID();
      const args = {
        id: ticketID,
        projectId: owned.projectID,
        title: "A fully specified manual change",
        description: "The requirements are already settled.",
        state: idea ? ("inbox" as const) : ("ready" as const),
      };
      const ctx = { userId: owned.userID, systemManager: false };
      await zero.transaction((tx) => zeroServerMutators.tickets.create.fn({ tx, ctx, args }));
      if (idea)
        await zero.transaction((tx) =>
          zeroServerMutators.tickets.move.fn({
            tx,
            ctx,
            args: {
              projectId: owned.projectID,
              ticketId: ticketID,
              state: "ready",
              expectedVersion: 1,
            },
          }),
        );
      await planning.recover();
      expect(await planning.get(owned.projectID, ticketID, owned.userID)).toBeNull();
      expect(
        await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
      ).toHaveLength(0);

      const documentID = crypto.randomUUID();
      const requirement = {
        summary: "A manual change with observable behavior.",
        acceptanceCriteria: [
          "The intended result is visible.",
          "An invalid value has a clear error.",
        ],
        nonGoals: ["No unrelated changes."],
      };
      const documents = createTicketDocumentController(database);
      const input = {
        commandId: documentID,
        expectedVersion: idea ? 2 : 1,
        expectedDocumentId: null,
        requirementRevisionId: null,
        title: args.title,
        description: args.description,
        requirement,
      };
      await documents.save(ticketID, owned.userID, input);
      await documents.save(ticketID, owned.userID, input);
      await planning.recover();
      expect(
        await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
      ).toHaveLength(0);
      expect(
        await database.client`SELECT requirement_approval_id AS id FROM kabiro.ticket WHERE id=${ticketID} AND requirement_approval_id IS NOT NULL`,
      ).toHaveLength(0);

      Object.assign(process.env, {
        KABIRO_FORGEJO_API_URL: `http://127.0.0.1:${forge.port}/api/v1/`,
        KABIRO_FORGEJO_TOKEN: "owned-unused-token",
        KABIRO_FORGEJO_OWNER: "owned",
      });
      const coding = createChangeAdmission(database, "owned-coding-model");
      const changes = createChangeController(
        database,
        {
          stop: async () => null,
        },
        async (id) => {
          ready.push(id);
        },
        async () => {},
        envForgejoClient(),
      );
      const commandID = crypto.randomUUID();
      const commission = {
        commandID,
        revisionID: documentID,
        admitBuild: (sql: Parameters<typeof coding.admitIn>[0], changeID: string) =>
          coding.admitIn(sql, changeID, owned.userID, {
            kind: "change-start",
            commandId: commandID,
          }),
      };
      const change = await changes.start(ticketID, owned.userID, commission);
      if (!change) throw new Error("Manual implementation was not admitted");
      await changes.start(ticketID, owned.userID, commission);
      await eventually(
        () => changes.get(change.id),
        (value) => value?.state === "active" && ready.includes(change.id),
        "Owned branch did not settle",
      );
      const turns = await database.client<
        { mode: string; kind: string; revision: string; prompt: string }[]
      >`
      SELECT turn.authority->>'mode' AS mode,turn.input->>'kind' AS kind,
        turn.authority->>'requirementRevisionId' AS revision,turn.meta->>'codingPromptText' AS prompt
      FROM kabiro.agent_turn turn
      WHERE turn.ticket_id=${ticketID} AND turn.coding_prompt_id IS NOT NULL`;
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ mode: "build", kind: "change-start", revision: documentID });
      expect(turns[0]?.prompt).toContain(requirement.acceptanceCriteria[1]);
      expect(creates).toBe(1);
      expect(await planning.get(owned.projectID, ticketID, owned.userID)).toMatchObject({
        mode: "build",
        entries: [],
        turn: undefined,
      });
      expect(
        await database.client`SELECT requirement_approval_id AS id FROM kabiro.ticket
      WHERE id=${ticketID} AND approved_requirement_revision_id=${documentID} AND requirement_approved_by=${owned.userID} AND requirement_approval_id IS NOT NULL`,
      ).toHaveLength(1);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await forge.stop(true);
      await database.client.end({ timeout: 0 });
      await host.dispose();
    }
  },
  60_000,
);

test("reading a ready Ticket cannot commission work or alter an explicitly admitted turn", async () => {
  const host = await kabiroProcess();
  const database = host.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    const tickets = [crypto.randomUUID(), crypto.randomUUID()];
    const commandID = crypto.randomUUID();
    const conversationID = crypto.randomUUID();
    for (let i = 0; i < 2; i++) {
      await database.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by)
        VALUES(${fixtureValue(tickets[i], "tickets[i]")},${owned.projectID},${`Retained requirements ${i}`},'ready',${owned.userID})`;
    }
    await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by)
      VALUES(${conversationID},${owned.projectID},${fixtureValue(tickets[1], "tickets[1]")},'plan',${owned.userID})`;
    const turns = createAgentTurnStore(database);
    const admitted = await turns.admit(
      {
        kind: "project-message",
        commandId: commandID,
        conversationId: conversationID,
        projectId: owned.projectID,
        ticketId: fixtureValue(tickets[1], "tickets[1]"),
        createdBy: owned.userID,
        text: "Retained explicit intent",
        intent: "requirements-interview",
      },
      {
        mode: "plan",
        conversationVersion: 1,
        modelId: "owned-planning-model",
        skillRevisionIds: [],
      },
    );
    const before = await turns.get(admitted.turn.id);
    // Reads cannot convert a ready Ticket into a conversation or model request.
    const planning = createProjectAgentController(database);
    expect(await planning.get(owned.projectID, tickets[0], owned.userID)).toBeNull();
    expect(await turns.get(admitted.turn.id)).toEqual(before);
    expect(
      await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${fixtureValue(tickets[0], "tickets[0]")}`,
    ).toHaveLength(0);
    expect(
      await database.client`SELECT id FROM kabiro.ticket WHERE id=ANY(${tickets}::uuid[])`,
    ).toHaveLength(2);
  } finally {
    await database.client.end({ timeout: 0 });
    await host.dispose();
  }
}, 60_000);
