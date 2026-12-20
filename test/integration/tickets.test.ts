import { expect, test } from "bun:test";
import { createPlanningTicketIn, insertInitialTicketIn } from "#db/ticket-authoring";
import { changeIdentity } from "#domain/change";
import { canonicalRequirementContent } from "#domain/requirement";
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
  mockForge,
  seedApprovalAndMerge,
  seedMember,
  seedProjectGraph,
  seedTicket,
  seedUser,
  seedVerification,
  sha,
  uid,
  withEnvSync,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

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

test(
  "initial authoring, requirement saves, follow-ups, Trash/Restore, dependencies, and Epic CRUD",
  () =>
    withTestDb(async (db) => {
      const owned = await fixture(undefined, undefined, db);
      const documents = createTicketDocumentController(db);
      const planning = createPlanningService(db);
      let trash: ReturnType<typeof createTicketTrashController> | undefined;
      try {
        // 1. Atomic rollback & idempotent planning ticket creation.
        const input = {
          id: uid(),
          projectId: owned.projectID,
          title: "Initial authoring",
          description: "Save requirements.",
          state: "ready" as const,
        };
        await expect(
          db.db.transaction(async (tx) => {
            await insertInitialTicketIn(tx, {
              ...input,
              createdBy: owned.userID,
              authoring: {
                id: uid(),
                canonicalContent: canonicalRequirementContent({
                  summary: input.description,
                  acceptanceCriteria: ["Retained."],
                  nonGoals: [],
                }),
                authorKind: "ai",
              },
            });
            throw new Error("Rejected");
          }),
        ).rejects.toThrow("Rejected");
        expect(await db.client`SELECT id FROM kabiro.ticket WHERE id=${input.id}`).toHaveLength(0);
        const create = (val = input, u = owned.userID) =>
          db.db.transaction((tx) => createPlanningTicketIn(tx, u, val));
        const [first, second] = await Promise.all([create(), create()]);
        expect(first).toEqual(second);
        await expect(create({ ...input, title: "Conflicting" })).rejects.toThrow(
          "different content",
        );
        await expect(create(input, uid())).rejects.toThrow("Project not found");

        // 2. Manual requirement saves transition inbox -> ready, enforce CAS, and support follow-ups.
        const ticketID = await seedTicket(db.client, owned.projectID, owned.userID, {
          title: "Inline",
          description: "Intent.",
          state: "inbox",
        });
        const partial = await documents.save(
          ticketID,
          owned.userID,
          docInput("Inline", "Intent.", []),
        );
        expect([
          partial.requirementRevisionId,
          (
            await db.client`SELECT state, version::int AS version FROM kabiro.ticket WHERE id=${ticketID}`
          )[0],
        ]).toEqual([null, { state: "inbox", version: 2 }]);
        await expect(
          documents.save(
            ticketID,
            owned.userID,
            docInput("Inline", "Intent.", ["One"], {
              expectedVersion: 1,
              expectedDocumentId: partial.id,
            }),
          ),
        ).rejects.toMatchObject({ code: "conflict" });

        const complete = await documents.save(
          ticketID,
          owned.userID,
          docInput("Inline", "Intent.", ["One"], {
            expectedVersion: 2,
            expectedDocumentId: partial.id,
          }),
        );
        const revID = complete.requirementRevisionId;
        if (!revID) throw new Error("Expected revision");
        expect(
          (
            await db.client`SELECT state, version::int AS version FROM kabiro.ticket WHERE id=${ticketID}`
          )[0],
        ).toEqual({ state: "ready", version: 3 });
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
        expect([
          fu.ticketId,
          await documents.followUp(ticketID, owned.userID, {
            commandId: fuCmd,
            expectedDocumentId: complete.id,
            requirementRevisionId: revID,
          }),
        ]).toEqual([fuCmd, fu]);

        // 3. Ticket Trash stops active runtime/agent/verification before allowing Restore.
        const [stoppedRuntimes, stoppedAgents, stoppedVerifications] = [
          [] as string[],
          [] as string[],
          [] as string[],
        ];
        trash = createTicketTrashController(
          db,
          {
            stop: async (id) => {
              stoppedRuntimes.push(id);
              await db.client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${id}`;
              return null;
            },
          },
          { stop: async (id) => void stoppedAgents.push(id) },
          { stopForTrash: async (id) => void stoppedVerifications.push(id) },
        );
        await trash.trash(owned.ticketID, owned.userID);
        await eventually(
          async () =>
            (
              await db.client<
                { state: string }[]
              >`SELECT state FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`
            )[0],
          (r) => r?.state === "stopped",
          "Trash stop did not settle",
          10_000,
        );
        expect([stoppedRuntimes, stoppedAgents, stoppedVerifications]).toEqual([
          [owned.attemptID],
          [owned.changeID],
          [owned.changeID],
        ]);
        const [trashed] = await db.client<
          { version: number }[]
        >`SELECT version::int AS version FROM kabiro.ticket WHERE id=${owned.ticketID}`;
        if (!trashed) throw new Error("Missing trashed ticket");
        await expect(
          trash.restore(owned.ticketID, owned.userID, trashed.version - 1),
        ).rejects.toThrow("Refresh Trash");
        await trash.restore(owned.ticketID, owned.userID, trashed.version);
        expect(
          (
            await db.client<
              { trashedAt: Date | null }[]
            >`SELECT trashed_at AS "trashedAt" FROM kabiro.ticket WHERE id=${owned.ticketID}`
          )[0]?.trashedAt,
        ).toBeNull();

        // 4. Dependency edges, delivered prerequisite gating, and Epic hierarchy CRUD.
        const admin = await seedUser(db.client, { name: "Admin", admin: true });
        const u = await seedUser(db.client, { name: "Dev" });
        const [{ projectId: pid }, { projectId: otherPid }] = [
          await seedProjectGraph(db.client, {
            existingUserId: admin,
            repositoryUrl: "http://127.0.0.1:9/owned-process-fixture/dependencies.git",
            membership: false,
          }),
          await seedProjectGraph(db.client, {
            existingUserId: admin,
            repositoryUrl: "http://127.0.0.1:9/owned-process-fixture/dependencies.git",
            membership: false,
          }),
        ];
        await seedMember(db.client, pid, u, { updatedBy: admin });
        const [t1, t2, foreign] = [
          await seedTicket(db.client, pid, u, { title: "Prereq" }),
          await seedTicket(db.client, pid, u, { title: "Dependent" }),
          await seedTicket(db.client, otherPid, u, { title: "Foreign" }),
        ];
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

        const [rev1, rev2] = [
          await approveTicketRequirement(
            db.client,
            t1,
            u,
            canonicalRequirementContent({
              summary: "S1",
              acceptanceCriteria: ["C1"],
              nonGoals: [],
            }),
          ),
          await approveTicketRequirement(
            db.client,
            t2,
            u,
            canonicalRequirementContent({
              summary: "S2",
              acceptanceCriteria: ["C2"],
              nonGoals: [],
            }),
          ),
        ];
        const ctrl = withEnvSync(
          {
            KABIRO_FORGEJO_API_URL: "http://127.0.0.1:9/api/v1/",
            KABIRO_FORGEJO_TOKEN: "tok",
            KABIRO_FORGEJO_OWNER: "owned-process-fixture",
          },
          () =>
            createChangeController(
              db,
              { stop: async () => null },
              undefined,
              undefined,
              mockForge({
                ensureBranch: async () => {
                  throw new Error("Must not create branch");
                },
              }),
            ),
        );
        await expect(
          ctrl.start(t2, u, { commandID: uid(), revisionID: rev2, admitBuild: async () => {} }),
        ).rejects.toMatchObject({
          code: "conflict",
          message: expect.stringContaining("Prerequisites must be delivered"),
        });

        const { changeID: c1, branchName: b1 } = changeIdentity(t1, rev1);
        await db.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,head_sha,state,created_by) VALUES(${c1},${pid},${t1},${rev1},${b1},${sha("a")},${sha("b")},'delivered',${u})`;
        const v1 = await seedVerification(db.client, c1, sha("b"), u);
        await seedApprovalAndMerge(db.client, {
          changeID: c1,
          verificationID: v1,
          commitSha: sha("b"),
          baseSha: sha("a"),
          userID: u,
          mergeState: "succeeded",
          stagingPromotion: deliveryPromotionJson({
            id: uid(),
            changeID: c1,
            commitSha: sha("b"),
            state: "succeeded",
            userID: u,
          }),
        });
        await db.client`UPDATE kabiro.ticket SET state='done' WHERE id=${t1}`;
        await db.db.transaction((tx) => requireDeliveredPrerequisites(tx, pid, t2));
        const { changeID: c2, branchName: b2 } = changeIdentity(t2, rev2);
        await db.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by) VALUES(${c2},${pid},${t2},${rev2},${b2},${sha("b")},'active',${u})`;
        expect(
          (
            await createChangeAdmission(db, "kabiro-coding-model").admit(c2, u, {
              kind: "change-start",
              commandId: uid(),
            })
          ).turn.command,
        ).toMatchObject({ ticketId: t2, changeId: c2 });

        const [rootId, childId] = [uid(), uid()];
        await planning.createEpic(u, {
          id: rootId,
          projectId: pid,
          title: "Root",
          description: "",
        });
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
        const epicTicket = await seedTicket(db.client, pid, u, { title: "Epic ticket" });
        await planning.assignTicketEpic(u, {
          projectId: pid,
          ticketId: epicTicket,
          epicId: childId,
          expectedVersion: 1,
        });
        expect(
          (await planning.getProjectBoard(u, pid)).activeTickets.find((t) => t.id === epicTicket)
            ?.epicId,
        ).toBe(childId);
      } finally {
        trash?.close();
        owned.restoreEnvironment();
      }
    }),
  60_000,
);
