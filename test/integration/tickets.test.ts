import { expect, test } from "bun:test";
import { drizzleTransaction } from "#db/client";
import { createPlanningTicketIn, insertInitialTicketIn } from "#db/ticket-authoring";
import { changeIdentity } from "#domain/change";
import { canonicalRequirementContent } from "#domain/requirement";
import type { createForgejoClient } from "#forge/forge";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { requireDeliveredPrerequisites } from "../../apps/kabiro/src/coding/change/api";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { createTicketTrashController } from "../../apps/kabiro/src/coding/change/trash";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { fixture } from "../fixtures/change-agent-turns";
import {
  approveTicketRequirement,
  deliveryPromotionJson,
  seedApprovalAndMerge,
  seedMember,
  seedProjectGraph,
  seedTicket,
  seedUser,
  seedVerification,
  sha,
  type TestDb,
  uid,
  withEnvSync,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

const admin = "01994a7d-0000-7000-8000-000000000001";
type Db = TestDb;

function withTicketDb<T>(
  run: (ctx: {
    db: Db;
    owned: Awaited<ReturnType<typeof fixture>>;
    documents: ReturnType<typeof createTicketDocumentController>;
    trackTrash: (
      c: ReturnType<typeof createTicketTrashController>,
    ) => ReturnType<typeof createTicketTrashController>;
  }) => Promise<T>,
) {
  return withTestDb(async (db) => {
    let scope: Awaited<ReturnType<typeof fixture>> | undefined;
    const controllers: ReturnType<typeof createTicketTrashController>[] = [];
    try {
      scope = await fixture(undefined, undefined, db);
      return await run({
        db,
        owned: scope,
        documents: createTicketDocumentController(db),
        trackTrash: (c) => {
          controllers.push(c);
          return c;
        },
      });
    } finally {
      for (const c of controllers) c.close();
      scope?.restoreEnvironment();
    }
  });
}

function offlineChangeController(db: Db) {
  return withEnvSync(
    {
      KABIRO_FORGEJO_API_URL: "http://127.0.0.1:9/api/v1/",
      KABIRO_FORGEJO_TOKEN: "owned-token",
      KABIRO_FORGEJO_OWNER: "owned-process-fixture",
    },
    () =>
      createChangeController(db, { stop: async () => null }, undefined, undefined, {
        getDefaultBranch: async () => ({ name: "main", headSha: sha("a") }),
        ensureBranch: async () => {
          throw new Error("Undelivered prerequisite cannot create a branch");
        },
      } as unknown as ReturnType<typeof createForgejoClient>),
  );
}

const docInput = (
  title: string,
  description: string,
  acceptanceCriteria: string[],
  extra: Partial<Parameters<ReturnType<typeof createTicketDocumentController>["save"]>[2]> = {},
) => ({
  commandId: uid(),
  expectedVersion: 1,
  expectedDocumentId: null as string | null,
  requirementRevisionId: null as string | null,
  title,
  description,
  requirement: { summary: description, acceptanceCriteria, nonGoals: [] as string[] },
  ...extra,
});

const ticketTest = (name: string, fn: Parameters<typeof withTicketDb>[0]) =>
  test(name, () => withTicketDb(fn), 60_000);

ticketTest(
  "initial Ticket authoring rolls back atomically and deduplicates identical planning commands",
  async ({ db, owned }) => {
    const input = {
      id: uid(),
      projectId: owned.projectID,
      title: "Initial authoring",
      description: "Save requirements without starting work.",
      state: "ready" as const,
    };
    const authoring = {
      requirement: {
        id: uid(),
        canonicalContent: canonicalRequirementContent({
          summary: input.description,
          acceptanceCriteria: ["Text is retained."],
          nonGoals: [],
        }),
      },
      document: { id: uid(), authorKind: "ai" as const },
    };

    await expect(
      db.client.begin(async (sql) => {
        await insertInitialTicketIn(drizzleTransaction(sql), {
          ...input,
          createdBy: owned.userID,
          authoring,
        });
        throw new Error("Caller rejected publication");
      }),
    ).rejects.toThrow("Caller rejected publication");
    expect(await db.client`SELECT id FROM kabiro.ticket WHERE id=${input.id}`).toHaveLength(0);

    const create = (value = input, userID: string = owned.userID) =>
      db.client.begin((sql) => createPlanningTicketIn(drizzleTransaction(sql), userID, value));
    const [first, second] = await Promise.all([create(), create()]);
    expect(first).toEqual(second);
    await expect(create({ ...input, title: "Conflicting intent" })).rejects.toThrow(
      "different content",
    );
    await expect(create(input, uid())).rejects.toThrow("Project not found");
  },
);

ticketTest(
  "manual requirement saves transition inbox Ideas to ready, enforce optimistic versions, and support follow-ups",
  async ({ db, owned, documents }) => {
    const ticketID = await seedTicket(db.client, owned.projectID, owned.userID, {
      title: "Inline requirements",
      description: "Existing product intent.",
      state: "inbox",
    });

    // Incomplete save retains inbox state without creating a requirement revision.
    const partial = await documents.save(
      ticketID,
      owned.userID,
      docInput("Inline requirements", "Existing product intent.", []),
    );
    expect(partial.requirementRevisionId).toBeNull();
    const [afterPartial] = await db.client<{ state: string; version: number }[]>`
      SELECT state, version::int AS version FROM kabiro.ticket WHERE id=${ticketID}`;
    expect(afterPartial).toEqual({ state: "inbox", version: 2 });

    // Stale expectedVersion is rejected.
    await expect(
      documents.save(
        ticketID,
        owned.userID,
        docInput("Inline requirements", "Existing product intent.", ["One criterion"], {
          expectedVersion: 1,
          expectedDocumentId: partial.id,
        }),
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    // Complete save advances ticket to ready and creates a requirement revision.
    const complete = await documents.save(
      ticketID,
      owned.userID,
      docInput("Inline requirements", "Existing product intent.", ["One criterion"], {
        expectedVersion: 2,
        expectedDocumentId: partial.id,
      }),
    );
    const revID = complete.requirementRevisionId;
    expect(revID).toBeTruthy();
    if (!revID) throw new Error("Expected requirementRevisionId after complete save");
    const [afterComplete] = await db.client<{ state: string; version: number }[]>`
      SELECT state, version::int AS version FROM kabiro.ticket WHERE id=${ticketID}`;
    expect(afterComplete).toEqual({ state: "ready", version: 3 });

    // Follow-up requires a delivered Ticket.
    await expect(
      documents.followUp(ticketID, owned.userID, {
        commandId: uid(),
        expectedDocumentId: complete.id,
        requirementRevisionId: revID,
      }),
    ).rejects.toThrow("delivered Ticket");

    await db.client`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revID}, requirement_approved_by=${owned.userID}, requirement_approved_at=now() WHERE id=${ticketID}`;
    const { changeID, branchName } = changeIdentity(ticketID, revID);
    await db.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,head_sha,state,created_by)
      VALUES(${changeID},${owned.projectID},${ticketID},${revID},${branchName},${sha("a")},${sha("b")},'delivered',${owned.userID})`;

    const fuCmd = uid();
    const fu = await documents.followUp(ticketID, owned.userID, {
      commandId: fuCmd,
      expectedDocumentId: complete.id,
      requirementRevisionId: revID,
    });
    expect(fu.ticketId).toBe(fuCmd);
    // Replay returns the same follow-up ticket.
    expect(
      await documents.followUp(ticketID, owned.userID, {
        commandId: fuCmd,
        expectedDocumentId: complete.id,
        requirementRevisionId: revID,
      }),
    ).toEqual(fu);
  },
);

ticketTest(
  "Ticket Trash stops active agent and verification work before allowing Restore",
  async ({ db, owned, trackTrash }) => {
    const stoppedRuntimes: string[] = [];
    const stoppedAgents: string[] = [];
    const stoppedVerifications: string[] = [];
    const trash = trackTrash(
      createTicketTrashController(
        db,
        {
          stop: async (id) => {
            stoppedRuntimes.push(id);
            await db.client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${id}`;
            return null;
          },
        },
        {
          stop: async (id) => {
            stoppedAgents.push(id);
          },
        },
        {
          stopForTrash: async (id) => {
            stoppedVerifications.push(id);
          },
        },
      ),
    );
    await trash.trash(owned.ticketID, owned.userID);
    await eventually(
      async () => {
        const [row] = await db.client<{ pending: boolean; version: number }[]>`
          SELECT trash_stop_pending AS pending, version::int AS version FROM kabiro.ticket WHERE id=${owned.ticketID}`;
        return row;
      },
      (row) => row?.pending === false,
      "Trash stop did not settle",
      10_000,
    );
    expect(stoppedRuntimes).toContain(owned.attemptID);
    expect(stoppedAgents).toContain(owned.changeID);
    expect(stoppedVerifications).toContain(owned.changeID);

    const [trashed] = await db.client<{ version: number }[]>`
      SELECT version::int AS version FROM kabiro.ticket WHERE id=${owned.ticketID}`;
    if (!trashed) throw new Error("Expected trashed ticket row");
    await expect(trash.restore(owned.ticketID, owned.userID, trashed.version - 1)).rejects.toThrow(
      "Refresh Trash",
    );
    await trash.restore(owned.ticketID, owned.userID, trashed.version);
    const [restored] = await db.client<{ trashedAt: Date | null }[]>`
      SELECT trashed_at AS "trashedAt" FROM kabiro.ticket WHERE id=${owned.ticketID}`;
    expect(restored?.trashedAt).toBeNull();
  },
);

test(
  "dependency edges enforce cycles, versions, Project scope, and delivered prerequisite gating",
  () =>
    withTestDb(async (db) => {
      const [pid, otherPid] = [uid(), uid()];
      await seedUser(db.client, { id: admin, name: "Dep Admin", admin: true });
      const u = await seedUser(db.client, { name: "Dep Dev" });
      for (const id of [pid, otherPid]) {
        await seedProjectGraph(db.client, {
          existingUserId: admin,
          projectId: id,
          projectSlug: `dep-${id}`,
          projectName: "Dep Project",
          repositoryUrl: "http://127.0.0.1:9/owned-process-fixture/dependencies.git",
          membership: false,
        });
      }
      await seedMember(db.client, pid, u, { updatedBy: admin });
      const planning = createPlanningService(db);
      const t1 = await seedTicket(db.client, pid, u, { title: "Prereq" });
      const t2 = await seedTicket(db.client, pid, u, { title: "Dependent" });
      const foreign = await seedTicket(db.client, otherPid, u, { title: "Foreign" });

      await planning.addTicketDependency(u, {
        projectId: pid,
        ticketId: t2,
        prerequisiteId: t1,
        expectedVersion: 1,
      });
      await expect(
        planning.addTicketDependency(u, {
          projectId: pid,
          ticketId: t1,
          prerequisiteId: t2,
          expectedVersion: 1,
        }),
      ).rejects.toThrow("cycle");
      await expect(
        planning.addTicketDependency(u, {
          projectId: pid,
          ticketId: t2,
          prerequisiteId: foreign,
          expectedVersion: 2,
        }),
      ).rejects.toThrow("not found");

      // Change start is blocked until prerequisite is truly delivered.
      const rev1 = await approveTicketRequirement(
        db.client,
        t1,
        u,
        canonicalRequirementContent({ summary: "S1", acceptanceCriteria: ["C1"], nonGoals: [] }),
      );
      const rev2 = await approveTicketRequirement(
        db.client,
        t2,
        u,
        canonicalRequirementContent({ summary: "S2", acceptanceCriteria: ["C2"], nonGoals: [] }),
      );
      const ctrl = offlineChangeController(db);
      await expect(
        ctrl.start(t2, u, {
          commandID: uid(),
          revisionID: rev2,
          admitBuild: async () => {},
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("Prerequisites must be delivered"),
      });

      // Mark t1 fully delivered (ticket=done, change=delivered, verification=succeeded, merge+promotion=succeeded).
      const { changeID: c1, branchName: b1 } = changeIdentity(t1, rev1);
      await db.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,head_sha,state,created_by)
        VALUES(${c1},${pid},${t1},${rev1},${b1},${sha("a")},${sha("b")},'delivered',${u})`;
      const v1 = uid();
      await seedVerification(db.client, c1, sha("b"), u, { id: v1, state: "succeeded" });
      await seedApprovalAndMerge(db.client, {
        changeID: c1,
        verificationID: v1,
        commitSha: sha("b"),
        baseSha: sha("a"),
        userID: u,
        mergeState: "succeeded",
      });
      await db.client`UPDATE kabiro.change SET staging_promotion=${deliveryPromotionJson({
        id: uid(),
        changeID: c1,
        commitSha: sha("b"),
        state: "succeeded",
        userID: u,
      })}::text::jsonb WHERE id=${c1}`;
      await db.client`UPDATE kabiro.ticket SET state='done' WHERE id=${t1}`;

      // Prerequisite now passes and admission succeeds.
      await db.client.begin((sql) => requireDeliveredPrerequisites(sql, pid, t2));
      const { changeID: c2, branchName: b2 } = changeIdentity(t2, rev2);
      await db.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
        VALUES(${c2},${pid},${t2},${rev2},${b2},${sha("b")},'active',${u})`;
      const admitted = await createChangeAdmission(db, "kabiro-coding-model").admit(c2, u, {
        kind: "change-start",
        commandId: uid(),
      });
      expect(admitted.turn.command).toMatchObject({ ticketId: t2, changeId: c2 });
    }),
  30_000,
);

test(
  "Epic CRUD enforces hierarchy cycles, version checks, and Ticket assignment",
  () =>
    withTestDb(async (db) => {
      const pid = uid();
      const u = await seedUser(db.client, { name: "Epic Dev" });
      await seedProjectGraph(db.client, {
        existingUserId: u,
        projectId: pid,
        projectSlug: `epic-${pid}`,
        projectName: "Epic Project",
        repositoryUrl: "https://forge.invalid/owned/epic.git",
      });
      const planning = createPlanningService(db);
      const rootId = uid();
      const childId = uid();
      await planning.createEpic(u, { id: rootId, projectId: pid, title: "Root", description: "" });
      await planning.createEpic(u, {
        id: childId,
        projectId: pid,
        title: "Child",
        description: "",
        parentId: rootId,
      });
      await expect(
        planning.updateEpic(u, {
          projectId: pid,
          epicId: rootId,
          expectedVersion: 1,
          parentId: childId,
        }),
      ).rejects.toThrow("cycle");

      const ticketId = await seedTicket(db.client, pid, u, { title: "Epic ticket" });
      await planning.assignTicketEpic(u, {
        projectId: pid,
        ticketId,
        epicId: childId,
        expectedVersion: 1,
      });
      const board = await planning.getProjectBoard(u, pid);
      expect(board.activeTickets.find((t) => t.id === ticketId)?.epicId).toBe(childId);
    }),
  30_000,
);
