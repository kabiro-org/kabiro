import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { zeroDrizzle } from "@rocicorp/zero/server/adapters/drizzle";
import { zeroQueries, zeroSchema } from "#zero-schema";
import { zeroServerMutators } from "#zero-schema/server";
import { kabiroProcess } from "../fixtures/kabiro-process";

const administrator = "01994a7d-0000-7000-8000-000000000001";
const uid = () => crypto.randomUUID();

const makeZero = (db: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>["db"]) =>
  zeroDrizzle(zeroSchema, db);

async function withEpicFixture<T>(
  run: (f: {
    database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    zero: ReturnType<typeof makeZero>;
    ctx: { userId: string; systemManager: boolean };
    projectId: string;
    otherProjectId: string;
    create: (title: string, parentId?: string | null, targetProjectId?: string) => Promise<string>;
    move: (epicId: string, parentId: string | null, expectedVersion?: number) => Promise<unknown>;
    assign: (ticketId: string, epicId: string | null, expectedVersion: number) => Promise<unknown>;
  }) => Promise<T>,
) {
  const process = await kabiroProcess();
  const database = process.connect();
  try {
    await process.start();
    const projectId = uid(),
      otherProjectId = uid(),
      userId = uid();
    await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES (${userId},'Owned Epic Developer',${`epic-${userId}@kabiro.local`},true)`;
    for (const id of [projectId, otherProjectId])
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES (${id},${`epic-${id}`},'Owned Epic Project','https://example.invalid/epics.git','main','.kabiro/actor-template.json',${administrator})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES (${projectId},${userId},'developer',${administrator})`;
    const zero = zeroDrizzle(zeroSchema, database.db);
    const ctx = { userId, systemManager: false };
    return await run({
      database,
      zero,
      ctx,
      projectId,
      otherProjectId,
      async create(title, parentId = null, targetProjectId = projectId) {
        const id = uid();
        await zero.transaction((tx) =>
          zeroServerMutators.epics.create.fn({
            tx,
            ctx,
            args: { id, projectId: targetProjectId, title, description: "", parentId },
          }),
        );
        return id;
      },
      move: (epicId, parentId, expectedVersion = 1) =>
        zero.transaction((tx) =>
          zeroServerMutators.epics.update.fn({
            tx,
            ctx,
            args: { projectId, epicId, expectedVersion, parentId },
          }),
        ),
      assign: (ticketId, epicId, expectedVersion) =>
        zero.transaction((tx) =>
          zeroServerMutators.tickets.assignEpic.fn({
            tx,
            ctx,
            args: { projectId, ticketId, epicId, expectedVersion },
          }),
        ),
    });
  } finally {
    await database.client.end();
    await process.dispose();
  }
}

test("Epic planning enforces Project scope, immutable approvals, membership and version conflicts", async () => {
  await withEpicFixture(
    async ({ zero, ctx, database, projectId, otherProjectId, create, move, assign }) => {
      const root = await create("Release");
      const child = await create("Onboarding", root);
      const otherRoot = await create("Other group");
      const ticketId = uid();
      await zero.transaction((tx) =>
        zeroServerMutators.tickets.create.fn({
          tx,
          ctx,
          args: { id: ticketId, projectId, title: "Deliver onboarding", description: "" },
        }),
      );
      const content = JSON.stringify({ summary: "Keep the approved onboarding intent" });
      const revisionId = uid(),
        approvalId = uid();
      await database.client`INSERT INTO kabiro.requirement_revision(id,ticket_id,ordinal,canonical_content,content_digest,created_by)
      VALUES (${revisionId},${ticketId},1,${content},${createHash("sha256").update(content).digest("hex")},${ctx.userId})`;
      await database.client`UPDATE kabiro.ticket
      SET requirement_approval_id=${approvalId},approved_requirement_revision_id=${revisionId},requirement_approved_by=${ctx.userId},requirement_approved_at=now()
      WHERE id=${ticketId}`;
      await assign(ticketId, child, 1);
      await move(child, otherRoot);
      const [membership] = await database.client<
        Array<{ epicId: string; state: string; version: number }>
      >`
      SELECT epic_id AS "epicId",state,version::float8 AS version FROM kabiro.ticket WHERE id=${ticketId}`;
      expect(membership).toEqual({ epicId: child, state: "inbox", version: 2 });
      const [revision] = await database.client<Array<{ content: string; approvalId: string }>>`
      SELECT canonical_content AS content,ticket.requirement_approval_id AS "approvalId"
      FROM kabiro.requirement_revision revision JOIN kabiro.ticket ticket ON ticket.approved_requirement_revision_id=revision.id
      WHERE revision.id=${revisionId}`;
      expect(revision).toEqual({ content, approvalId });
      const query = zeroQueries.epics.list.fn({ args: { projectId }, ctx });
      expect((await zero.run(query)).map((e) => e.id).sort()).toEqual(
        [root, child, otherRoot].sort(),
      );

      await expect(move(child, null)).rejects.toThrow("Epic version conflict");
      await move(child, null, 2);
      await expect(assign(ticketId, null, 1)).rejects.toThrow("Ticket version conflict");
      await assign(ticketId, null, 2);
      const [unassigned] = await database.client<
        Array<{ epic_id: string | null; state: string }>
      >`SELECT epic_id,state FROM kabiro.ticket WHERE id=${ticketId}`;
      expect(unassigned).toEqual({ epic_id: null, state: "inbox" });

      const foreign = uid();
      await database.client`INSERT INTO kabiro.epic(id,project_id,title,created_by) VALUES (${foreign},${otherProjectId},'Private Epic',${administrator})`;
      expect(
        await zero.run(zeroQueries.epics.list.fn({ args: { projectId: otherProjectId }, ctx })),
      ).toEqual([]);
      await expect(create("Cross-Project", foreign)).rejects.toThrow("Parent Epic not found");
      await expect(move(root, foreign)).rejects.toThrow("Parent Epic not found");
      await expect(assign(ticketId, foreign, 3)).rejects.toThrow("Epic not found");
      await expect(create("Denied", null, otherProjectId)).rejects.toThrow("Project not found");

      await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectId} AND user_id=${ctx.userId}`;
      expect(await zero.run(query)).toEqual([]);
      await expect(create("Revoked")).rejects.toThrow("Project not found");
      await expect(move(root, null)).rejects.toThrow("Project not found");
      await expect(assign(ticketId, root, 3)).rejects.toThrow("Project not found");
    },
  );
}, 30_000);

test("concurrent Epic moves and direct database writes cannot create hierarchy cycles", async () => {
  await withEpicFixture(async ({ database, projectId, otherProjectId, create, move }) => {
    const root = await create("Root");
    const child = await create("Child", root);
    const leaf = await create("Leaf", child);
    await expect(move(root, leaf)).rejects.toThrow();
    await expect(move(root, root)).rejects.toThrow();
    expect(
      (
        await database.client<
          Array<{ parent_id: string | null }>
        >`SELECT parent_id FROM kabiro.epic WHERE id=${root}`
      )[0]?.parent_id,
    ).toBeNull();

    const [first, second] = [await create("First"), await create("Second")];
    const simultaneous = await Promise.allSettled([move(first, second), move(second, first)]);
    expect(simultaneous.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rows = await database.client<
      Array<{ id: string; parent: string | null }>
    >`SELECT id,parent_id AS parent FROM kabiro.epic WHERE id IN (${first},${second})`;
    expect(rows.filter((r) => r.parent !== null)).toHaveLength(1);

    const [directA, directB] = [await create("Direct A"), await create("Direct B")];
    const direct = await Promise.allSettled([
      database.client`UPDATE kabiro.epic SET parent_id=${directB} WHERE id=${directA}`,
      database.client`UPDATE kabiro.epic SET parent_id=${directA} WHERE id=${directB}`,
    ]);
    expect(direct.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(
      database.client`UPDATE kabiro.epic SET project_id=${otherProjectId} WHERE id=${directA}`.execute(),
    ).rejects.toThrow("immutable");
    const other = uid();
    await database.client`INSERT INTO kabiro.epic(id,project_id,title,created_by) VALUES (${other},${otherProjectId},'Other',${administrator})`;
    await expect(
      database.client`UPDATE kabiro.epic SET parent_id=${other} WHERE id=${root}`.execute(),
    ).rejects.toThrow();
    const [insertA, insertB] = [uid(), uid()];
    await expect(
      database.client`INSERT INTO kabiro.epic(id,project_id,parent_id,title,created_by)
        VALUES (${insertA},${projectId},${insertB},'Insert A',${administrator}),(${insertB},${projectId},${insertA},'Insert B',${administrator})`.execute(),
    ).rejects.toThrow("cycle");
  });
}, 30_000);
