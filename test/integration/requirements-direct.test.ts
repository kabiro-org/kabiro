import { expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/api";
import { fixture } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/forge";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

test.each([false, true])(
  "contributor commissions manual Requirements (fromIdeas=%s) without planning AI and starts Build",
  async (fromIdeas) => {
    const host = await kabiroProcess();
    const database = host.connect();
    const keys = [
      "KABIRO_FORGEJO_API_URL",
      "KABIRO_FORGEJO_TOKEN",
      "KABIRO_FORGEJO_OWNER",
    ] as const;
    const previous = keys.map((k) => [k, process.env[k]] as const);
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
      await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
      await database.client`UPDATE kabiro.project SET repository_url=${`http://127.0.0.1:${forge.port}/owned/manual.git`} WHERE id=${owned.projectID}`;

      const planning = createProjectAgentController(database);
      const board = createPlanningService(database);
      const ticketID = crypto.randomUUID();
      await board.createTicket(owned.userID, {
        id: ticketID,
        projectId: owned.projectID,
        title: "Manual change",
        description: "Settled requirements.",
        state: fromIdeas ? "inbox" : "ready",
      });
      if (fromIdeas)
        await board.moveTicket(owned.userID, {
          projectId: owned.projectID,
          ticketId: ticketID,
          state: "ready",
          expectedVersion: 1,
        });

      expect(await planning.get(owned.projectID, ticketID, owned.userID)).toBeNull();
      expect(
        await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
      ).toHaveLength(0);

      const documentID = crypto.randomUUID();
      const requirement = {
        summary: "A manual change with observable behavior.",
        acceptanceCriteria: ["Intended result is visible.", "Invalid value returns a clear error."],
        nonGoals: ["No unrelated changes."],
      };
      const saved = await createTicketDocumentController(database).save(ticketID, owned.userID, {
        commandId: documentID,
        expectedVersion: fromIdeas ? 2 : 1,
        expectedDocumentId: null,
        requirementRevisionId: null,
        title: "Manual change",
        description: "Settled requirements.",
        requirement,
      });
      const revisionID = saved.requirementRevisionId;
      if (!revisionID) throw new Error("Saved requirement revision ID missing");
      expect(revisionID).not.toBe(documentID);
      expect(
        await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
      ).toHaveLength(0);

      Object.assign(process.env, {
        KABIRO_FORGEJO_API_URL: `http://127.0.0.1:${forge.port}/api/v1/`,
        KABIRO_FORGEJO_TOKEN: "owned-unused-token",
        KABIRO_FORGEJO_OWNER: "owned",
      });
      const coding = createChangeAdmission(database, "owned-coding-model");
      const changes = createChangeController(
        database,
        { stop: async () => null },
        async (id) => {
          ready.push(id);
        },
        async () => {},
        envForgejoClient(),
      );
      const commandID = crypto.randomUUID();
      const commission = {
        commandID,
        revisionID,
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
        (v) => v?.state === "active" && ready.includes(change.id),
        "Owned branch did not settle",
      );
      const turns = await database.client<
        { mode: string; kind: string; revision: string; prompt: string }[]
      >`
        SELECT authority->>'mode' AS mode,input->>'kind' AS kind,
          authority->>'requirementRevisionId' AS revision,meta->>'codingPromptText' AS prompt
        FROM kabiro.agent_turn WHERE ticket_id=${ticketID} AND coding_prompt_id IS NOT NULL`;
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ mode: "build", kind: "change-start", revision: revisionID });
      expect(turns[0]?.prompt).toContain(requirement.acceptanceCriteria[1]);
      expect(creates).toBe(1);
      expect(
        await database.client`SELECT approved_requirement_revision_id FROM kabiro.ticket
          WHERE id=${ticketID} AND approved_requirement_revision_id=${revisionID} AND requirement_approved_by=${owned.userID}`,
      ).toHaveLength(1);
    } finally {
      for (const [k, v] of previous) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await forge.stop(true);
      await database.client.end({ timeout: 0 });
      await host.dispose();
    }
  },
  60_000,
);
