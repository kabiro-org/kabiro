import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { change as changeModel } from "#db/schema";
import { changeIdentity } from "#domain/change";
import type { createForgejoClient } from "#forge/forge";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { requireDeliveredPrerequisites } from "../../apps/kabiro/src/coding/change/api";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/api";
import { envForgejoClient } from "../fixtures/forge";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const admin = "01994a7d-0000-7000-8000-000000000001";

test("Planning admitted Change lookup is Ticket-keyed and uses the same planning transaction", async () => {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const planning = createPlanningService(f.database);
  const prereqID = uid(),
    pendingID = uid(),
    pendingAppID = uid();
  const pendingChange = changeIdentity(pendingID, pendingAppID);
  const args = (ticketId: string, prerequisiteId = prereqID) => ({
    projectId: f.projectID,
    ticketId,
    prerequisiteId,
    expectedVersion: 1,
  });
  const add = (tid: string, prereq = prereqID, actorId = f.userID) =>
    planning.addTicketDependency(actorId, args(tid, prereq));
  try {
    for (const id of [prereqID, pendingID])
      await f.database
        .client`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${id},${f.projectID},'Owned unadmitted prerequisite',${f.userID})`;
    await expect(add(f.ticketID)).rejects.toThrow("already been admitted");
    await f.database
      .client`UPDATE kabiro.change SET state='cancelled',cancelled_at=now() WHERE id=${f.changeID}`;
    await expect(add(f.ticketID)).rejects.toThrow("already been admitted");
    await add(prereqID, f.ticketID);
    const content = JSON.stringify({
      summary: "Owned pending admission",
      acceptanceCriteria: ["Keep dependency edits bound to their planning transaction"],
      nonGoals: [],
    });
    const revID = uid();
    await f.database
      .client`INSERT INTO kabiro.requirement_revision(id,ticket_id,ordinal,canonical_content,content_digest,created_by) VALUES(${revID},${pendingID},1,${content},${sha256(content)},${f.userID})`;
    await f.database
      .client`UPDATE kabiro.ticket SET requirement_approval_id=${pendingAppID},approved_requirement_revision_id=${revID},requirement_approved_by=${f.userID},requirement_approved_at=now() WHERE id=${pendingID}`;
    await expect(
      f.database.db.transaction(async (tx) => {
        await tx.insert(changeModel).values({
          id: pendingChange.changeID,
          projectId: f.projectID,
          ticketId: pendingID,
          requirementApprovalId: pendingAppID,
          branchName: pendingChange.branchName,
          baseSha: "a".repeat(40),
          state: "active",
          createdBy: f.userID,
        });
        const txPlanning = createPlanningService({
          ...f.database,
          db: tx as typeof f.database.db,
        });
        await txPlanning.addTicketDependency(f.userID, args(pendingID));
      }),
    ).rejects.toThrow("already been admitted");
    expect(
      await f.database.client`SELECT id FROM kabiro.change WHERE id=${pendingChange.changeID}`,
    ).toHaveLength(0);
    expect(
      await f.database
        .client`SELECT ticket_id FROM kabiro.ticket_dependency WHERE ticket_id IN (${f.ticketID},${pendingID})`,
    ).toHaveLength(0);
    expect(
      (
        await f.database.client<
          { version: number }[]
        >`SELECT version::int AS version FROM kabiro.ticket WHERE id IN (${f.ticketID},${pendingID})`
      ).map((r) => r.version),
    ).toEqual([1, 1]);
    await expect(add(pendingID, prereqID, uid())).rejects.toThrow("Project not found");
  } finally {
    await f.dispose();
  }
}, 30_000);

function changeController(
  db: Parameters<typeof createChangeController>[0],
  apiURL = "http://127.0.0.1:9/api/v1/",
) {
  const cfg = {
    KABIRO_FORGEJO_API_URL: apiURL,
    KABIRO_FORGEJO_TOKEN: "owned-unused-dependency-token",
    KABIRO_FORGEJO_OWNER: "owned-process-fixture",
  };
  const prev = Object.fromEntries(Object.keys(cfg).map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, cfg);
    return createChangeController(
      db,
      { stop: async () => null },
      undefined,
      undefined,
      apiURL === "http://127.0.0.1:9/api/v1/"
        ? ({
            getDefaultBranch: async () => ({ name: "main", headSha: "a".repeat(40) }),
            ensureBranch: async () => {
              throw new Error("Undelivered dependency proof cannot create a branch");
            },
          } as unknown as ReturnType<typeof createForgejoClient>)
        : envForgejoClient(),
    );
  } finally {
    for (const [k, v] of Object.entries(prev))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

async function withDeps<T>(run: (o: Awaited<ReturnType<typeof createFixture>>) => Promise<T>) {
  const o = await createFixture();
  try {
    return await run(o);
  } finally {
    await o.dispose();
  }
}

async function createFixture() {
  const proc = await kabiroProcess(),
    db = proc.connect();
  try {
    await proc.start();
    const pid = uid(),
      otherPid = uid(),
      u = uid();
    await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${u},'Owned Dependency Developer',${`dependency-${u}@kabiro.local`},true)`;
    for (const id of [pid, otherPid])
      await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${id},${`dependency-${id}`},'Owned Dependency Project','http://127.0.0.1:9/owned-process-fixture/dependencies.git','main','.kabiro/actor-template.json',${admin})`;
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${pid},${u},'developer',${admin})`;
    const planning = createPlanningService(db);
    const ctx = { userId: u };
    return {
      db,
      planning,
      ctx,
      pid,
      otherPid,
      async ticket(title: string, project = pid) {
        const id = uid();
        await db.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${id},${project},${title},${u})`;
        return id;
      },
      edge: (
        kind: "add" | "remove",
        ticketId: string,
        prerequisiteId: string,
        expectedVersion = 1,
      ) =>
        kind === "add"
          ? planning.addTicketDependency(u, {
              projectId: pid,
              ticketId,
              prerequisiteId,
              expectedVersion,
            })
          : planning.removeTicketDependency(u, {
              projectId: pid,
              ticketId,
              prerequisiteId,
              expectedVersion,
            }),
      edges: async () => (await planning.getProjectBoard(u, pid)).dependencies,
      async approved(ticketId: string) {
        const revisionId = uid(),
          approvalId = uid();
        const content = JSON.stringify({
          summary: "Exact dependent intent",
          acceptanceCriteria: ["Deliver it"],
          nonGoals: [],
        });
        await db.client`INSERT INTO kabiro.requirement_revision(id,ticket_id,ordinal,canonical_content,content_digest,created_by) VALUES(${revisionId},${ticketId},1,${content},${sha256(content)},${u})`;
        await db.client`UPDATE kabiro.ticket SET requirement_approval_id=${approvalId},approved_requirement_revision_id=${revisionId},requirement_approved_by=${u},requirement_approved_at=now() WHERE id=${ticketId}`;
        return {
          ticketId,
          revisionId,
          approvalId,
          commission: { commandID: uid(), revisionID: revisionId, admitBuild: async () => {} },
          ...changeIdentity(ticketId, approvalId),
        };
      },
      async change(a: {
        ticketId: string;
        approvalId: string;
        changeID: string;
        branchName: string;
      }) {
        await db.client`INSERT INTO kabiro.change(id,project_id,ticket_id,requirement_approval_id,branch_name,base_sha,state,created_by)
          VALUES(${a.changeID},${pid},${a.ticketId},${a.approvalId},${a.branchName},${"a".repeat(40)},'active',${u})`;
        return a.changeID;
      },
      async green(cid: string) {
        const id = uid();
        await db.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,completed_at,created_by) VALUES(${id},${cid},${"d".repeat(40)},1,1,'succeeded',now(),${u})`;
        return id;
      },
      async delivered(tid: string, cid: string, vid: string) {
        const appId = uid();
        await db.client.begin(async (sql) => {
          await sql`UPDATE kabiro.change
            SET delivery_approvals = delivery_approvals || ${JSON.stringify([
              {
                id: appId,
                verificationId: vid,
                commitSha: "d".repeat(40),
                approvedBy: u,
                approvedAt: new Date().toISOString(),
                candidateReviewId: null,
                monitoringIncidentId: null,
                monitoringPolicyId: null,
              },
            ])}::jsonb,
              meta = meta || jsonb_build_object(
                'merge',
                jsonb_build_object(
                  'id', ${uid()}::text,
                  'state', 'succeeded',
                  'approvalId', ${appId}::text,
                  'commitSha', ${"d".repeat(40)}::text,
                  'baseSha', ${"a".repeat(40)}::text,
                  'pullRequestNumber', 1,
                  'mergeSha', ${"d".repeat(40)}::text,
                  'error', NULL::text,
                  'createdBy', ${u}::text,
                  'createdAt', now()::text,
                  'updatedAt', now()::text,
                  'completedAt', now()::text
                )
              )
            WHERE id=${cid}`;
          const now = new Date().toISOString();
          await sql`UPDATE kabiro.change
            SET state='delivered',
              staging_promotions = staging_promotions || ${JSON.stringify([
                {
                  id: uid(),
                  ordinal: 1,
                  commitSha: "d".repeat(40),
                  previousRuntimeAttemptId: null,
                  replacementRuntimeAttemptId: null,
                  supersedesId: null,
                  retryCommandId: null,
                  state: "succeeded",
                  lastError: null,
                  activeKey: null,
                  idempotencyKey: `delivery.promotion:${cid}:1`,
                  createdBy: u,
                  requestedAt: now,
                  updatedAt: now,
                  completedAt: now,
                },
              ])}::jsonb
            WHERE id=${cid}`;
          await sql`UPDATE kabiro.ticket SET state='done' WHERE id=${tid}`;
        });
      },
      dispose: async () => {
        await db.client.end();
        await proc.dispose();
      },
    };
  } catch (cause) {
    await db.client.end();
    await proc.dispose();
    throw cause;
  }
}

test("dependency planning enforces directed edges, Project scope, membership and Ticket versions", async () => {
  await withDeps(async (o) => {
    const { db, ctx, pid, otherPid, planning } = o;
    const first = await o.ticket("First delivery"),
      second = await o.ticket("Dependent implementation"),
      third = await o.ticket("Shared prerequisite"),
      foreign = await o.ticket("Private prerequisite", otherPid);
    await o.edge("add", second, first);
    expect((await o.edges()).map((e) => [e.ticketId, e.prerequisiteId])).toEqual([[second, first]]);
    await expect(o.edge("add", second, third)).rejects.toThrow("version conflict");
    await expect(o.edge("add", second, first, 2)).rejects.toThrow("already linked");
    await expect(o.edge("add", first, first)).rejects.toThrow();
    await expect(o.edge("add", first, second)).rejects.toThrow("cycle");
    await expect(o.edge("add", second, foreign, 2)).rejects.toThrow("not found");
    await o.edge("add", second, third, 2);
    expect(await o.edges()).toHaveLength(2);
    await expect(o.edge("remove", second, first, 2)).rejects.toThrow("version conflict");
    await o.edge("remove", second, first, 3);
    expect((await o.edges()).map((e) => e.prerequisiteId)).toEqual([third]);
    await expect(o.edge("remove", second, first, 4)).rejects.toThrow("not found");
    expect(
      (
        await db.client<
          Array<{ version: number; state: string }>
        >`SELECT version::float8 AS version,state FROM kabiro.ticket WHERE id=${second}`
      )[0],
    ).toEqual({ version: 4, state: "inbox" });

    await db.client`UPDATE kabiro.ticket SET state='cancelled' WHERE id=${third}`;
    expect(await o.edges()).toHaveLength(1);
    await expect(planning.getProjectBoard(ctx.userId, otherPid)).rejects.toThrow(
      "Project not found",
    );
    expect((await planning.getProjectBoard(admin, pid)).dependencies).toHaveLength(1);
    await db.client`DELETE FROM kabiro.project_membership WHERE project_id=${pid} AND user_id=${ctx.userId}`;
    await expect(o.edges()).rejects.toThrow("Project not found");
    await expect(o.edge("add", first, third)).rejects.toThrow("Project not found");
    await expect(o.edge("remove", second, third, 4)).rejects.toThrow("Project not found");
  });
}, 30_000);

test("Change and Build commands require exact delivered prerequisites, not cancelled, Done or green work", async () => {
  await withDeps(async (o) => {
    const { db, pid, ctx } = o;
    const ctrl = changeController(db);
    const first = await o.ticket("First delivery"),
      second = await o.ticket("Dependent implementation");
    const appFirst = await o.approved(first),
      appSecond = await o.approved(second);
    await o.edge("add", second, first);
    const startSecond = (actor = ctx.userId) => ctrl.start(second, actor, appSecond.commission);
    await expect(startSecond()).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Prerequisites must be delivered"),
    });
    const outsider = uid();
    await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${outsider},'Owned non-member',${`${outsider}@dependencies.test`},true)`;
    await expect(startSecond(outsider)).rejects.toMatchObject({ code: "not-found" });
    await expect(startSecond(uid())).rejects.toThrow("Account access is disabled");
    await expect(
      db.client.begin((sql) => requireDeliveredPrerequisites(sql, pid, second)),
    ).rejects.toThrow("Prerequisites must be delivered");
    await db.client`UPDATE kabiro.ticket SET state='cancelled' WHERE id=${first}`;
    await expect(startSecond()).rejects.toThrow("Prerequisites must be delivered");
    expect(await o.edges()).toHaveLength(1);
    await db.client`UPDATE kabiro.ticket SET state='done' WHERE id=${first}`;
    await expect(startSecond()).rejects.toThrow("Prerequisites must be delivered");
    const cid = await o.change(appFirst);
    const vid = await o.green(cid);
    await expect(startSecond()).rejects.toThrow("Prerequisites must be delivered");
    await expect(
      db.client.begin((sql) => requireDeliveredPrerequisites(sql, pid, second)),
    ).rejects.toThrow("Prerequisites must be delivered");
    expect(await db.client`SELECT id FROM kabiro.change WHERE ticket_id=${second}`).toHaveLength(0);

    await o.delivered(first, cid, vid);
    await o.change(appSecond);
    const adm = createChangeAdmission(db, "kabiro-coding-model");
    const admitted = await adm.admit(appSecond.changeID, ctx.userId, {
      kind: "change-start",
      commandId: uid(),
    });
    expect(admitted.turn.command).toMatchObject({ ticketId: second, changeId: appSecond.changeID });
    const third = await o.ticket("New prerequisite");
    await expect(o.edge("add", second, third, 2)).rejects.toThrow("already been admitted");
    await expect(
      db.client`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${pid},${second},${third},${ctx.userId})`.execute(),
    ).rejects.toThrow("already been admitted");
    await db.client`UPDATE kabiro.ticket SET state='cancelled' WHERE id=${first}`;
    await expect(
      adm.admit(appSecond.changeID, ctx.userId, { kind: "change-start", commandId: uid() }),
    ).rejects.toThrow("First delivery");
    expect(
      await db.client`SELECT id FROM kabiro.agent_turn WHERE change_id=${appSecond.changeID}`,
    ).toHaveLength(1);
    await o.edge("remove", second, first, 2);
    expect(await o.edges()).toHaveLength(0);
  });
}, 30_000);

test("dependency admission rereads after a planning write and late edges lose to an admitted Change", async () => {
  await withDeps(async (o) => {
    const { db, pid, ctx } = o;
    const held = Promise.withResolvers<number>(),
      release = Promise.withResolvers<void>();
    let writer: Promise<unknown> | undefined, starting: Promise<unknown> | undefined;
    try {
      const ctrl = changeController(db);
      const first = await o.ticket("Waiting delivery"),
        second = await o.ticket("Race-dependent");
      const approved = await o.approved(second);
      writer = db.client.begin(async (sql) => {
        await sql`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${pid},${second},${first},${ctx.userId})`;
        held.resolve(
          (await sql<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]?.pid ?? 0,
        );
        await release.promise;
      });
      await held.promise;
      starting = ctrl.start(second, ctx.userId, approved.commission);
      void starting.catch(() => {});
      await eventually(
        async () =>
          db.client`SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid)) > 0`,
        (rows) => rows.length >= 1,
        "Change start did not wait for dependency edit",
      );
      release.resolve();
      await writer;
      await expect(starting).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("Waiting delivery"),
      });
      await expect(
        db.client.begin((sql) => requireDeliveredPrerequisites(sql, pid, second)),
      ).rejects.toThrow("Waiting delivery");
      expect(await db.client`SELECT id FROM kabiro.change WHERE ticket_id=${second}`).toHaveLength(
        0,
      );

      const third = await o.ticket("Admission wins");
      const admitted = await o.approved(third);
      const holdAdm = Promise.withResolvers<number>(),
        relAdm = Promise.withResolvers<void>();
      const admitting = db.client.begin(async (sql) => {
        await sql`SELECT id FROM kabiro.ticket WHERE id=${third} FOR UPDATE`;
        await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,requirement_approval_id,branch_name,base_sha,state,created_by)
          VALUES(${admitted.changeID},${pid},${third},${admitted.approvalId},${admitted.branchName},${"a".repeat(40)},'active',${ctx.userId})`;
        holdAdm.resolve(
          (await sql<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]?.pid ?? 0,
        );
        await relAdm.promise;
      });
      let editing: Promise<unknown> | undefined, directEditing: Promise<unknown> | undefined;
      try {
        const admPID = await holdAdm.promise;
        editing = o.edge("add", third, first);
        void editing.catch(() => {});
        directEditing =
          db.client`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${pid},${third},${first},${ctx.userId})`.execute();
        void directEditing.catch(() => {});
        await eventually(
          async () =>
            db.client`SELECT pid FROM pg_stat_activity WHERE ${admPID} = ANY(pg_blocking_pids(pid))`,
          (rows) => rows.length > 0,
          "Dependency edit did not wait for Change admission",
        );
        relAdm.resolve();
        await admitting;
        await expect(editing).rejects.toThrow("already been admitted");
        await expect(directEditing).rejects.toThrow("already been admitted");
        expect(
          await db.client`SELECT ticket_id FROM kabiro.ticket_dependency WHERE ticket_id=${third}`,
        ).toHaveLength(0);
      } finally {
        relAdm.resolve();
        await Promise.allSettled([admitting, editing, directEditing]);
      }
    } finally {
      release.resolve();
      await Promise.allSettled([writer, starting]);
    }
  });
}, 30_000);

test("concurrent and direct dependency writes cannot create cycles or bypass scope", async () => {
  await withDeps(async (o) => {
    const { db, pid, ctx } = o;
    const first = await o.ticket("First"),
      second = await o.ticket("Second");
    expect(
      (await Promise.allSettled([o.edge("add", first, second), o.edge("add", second, first)]))
        .map((r) => r.status)
        .sort(),
    ).toEqual(["fulfilled", "rejected"]);
    expect(await o.edges()).toHaveLength(1);
    const a = await o.ticket("Direct A"),
      b = await o.ticket("Direct B");
    const direct = await Promise.allSettled([
      db.client`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${pid},${a},${b},${ctx.userId})`,
      db.client`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${pid},${b},${a},${ctx.userId})`,
    ]);
    expect(direct.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const c = await o.ticket("Multi-row C"),
      d = await o.ticket("Multi-row D"),
      e = await o.ticket("Multi-row E");
    await expect(
      db.client`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${pid},${c},${d},${ctx.userId}),(${pid},${d},${e},${ctx.userId}),(${pid},${e},${c},${ctx.userId})`.execute(),
    ).rejects.toThrow("cycle");
    const foreign = await o.ticket("Foreign", o.otherPid);
    for (const prereq of [foreign, c])
      await expect(
        db.client`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${pid},${c},${prereq},${ctx.userId})`.execute(),
      ).rejects.toThrow();
    await expect(
      db.client`UPDATE kabiro.ticket_dependency SET prerequisite_id=${c} WHERE ticket_id IN (${first},${second})`.execute(),
    ).rejects.toThrow("immutable");
    const shared = await o.ticket("Shared");
    expect(
      (await Promise.allSettled([o.edge("add", shared, c), o.edge("add", shared, d)]))
        .map((r) => r.status)
        .sort(),
    ).toEqual(["fulfilled", "rejected"]);
    expect(
      (
        await db.client<
          Array<{ count: number }>
        >`SELECT count(*)::integer AS count FROM kabiro.ticket_dependency WHERE ticket_id=${shared}`
      )[0]?.count,
    ).toBe(1);
  });
}, 30_000);

test("a dependent Change resolves the current delivered default after waiting for planning", async () => {
  await withDeps(async (o) => {
    let defaultSHA = "a".repeat(40),
      forgeReads = 0;
    const branches = new Map<string, string>();
    const forge = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        forgeReads += 1;
        const path = decodeURIComponent(new URL(req.url).pathname);
        if (path === "/api/v1/repos/owned-process-fixture/dependencies")
          return Response.json({
            name: "dependencies",
            default_branch: "main",
            owner: { login: "owned-process-fixture" },
          });
        if (req.method === "POST" && path.endsWith("/branches")) {
          const input = (await req.json()) as { new_branch_name: string; old_ref_name: string };
          branches.set(input.new_branch_name, input.old_ref_name);
          return Response.json(
            { name: input.new_branch_name, commit: { id: input.old_ref_name } },
            { status: 201 },
          );
        }
        const name = path.split("/branches/")[1];
        const sha = name === "main" ? defaultSHA : name ? branches.get(name) : undefined;
        return sha
          ? Response.json({ name, commit: { id: sha } })
          : new Response(null, { status: 404 });
      },
    });
    const held = Promise.withResolvers<number>(),
      release = Promise.withResolvers<void>();
    let writer: Promise<unknown> | undefined;
    let starting: ReturnType<ReturnType<typeof changeController>["start"]> | undefined;
    try {
      const first = await o.ticket("Delivered first"),
        second = await o.ticket("Build on first");
      const appFirst = await o.approved(first),
        appSecond = await o.approved(second);
      await o.edge("add", second, first);
      const cid = await o.change(appFirst);
      await o.delivered(first, cid, await o.green(cid));
      await o.db
        .client`UPDATE kabiro.project SET repository_url=${`http://127.0.0.1:${forge.port}/owned-process-fixture/dependencies.git`} WHERE id=${o.pid}`;
      writer = o.db.client.begin(async (sql) => {
        await sql`SELECT id FROM kabiro.ticket WHERE id=${second} FOR UPDATE`;
        held.resolve(
          (await sql<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]?.pid ?? 0,
        );
        await release.promise;
      });
      const backendPid = await held.promise;
      const ctrl = changeController(o.db, `http://127.0.0.1:${forge.port}/api/v1/`);
      starting = ctrl.start(second, o.ctx.userId, appSecond.commission);
      void starting.catch(() => {});
      await eventually(
        async () =>
          o.db
            .client`SELECT pid FROM pg_stat_activity WHERE ${backendPid} = ANY(pg_blocking_pids(pid))`,
        (rows) => rows.length > 0,
        "Change did not wait for planning",
      );
      expect(forgeReads).toBe(0);
      defaultSHA = "d".repeat(40);
      release.resolve();
      await writer;
      const change = await starting;
      expect(change).toMatchObject({ baseSha: defaultSHA, ticketId: second });
      const cur = await eventually(
        async () => ctrl.get(change?.id ?? ""),
        (v) => v?.state === "active",
        "Controlled branch reconciliation did not complete",
      );
      expect(cur?.branchHeadSha).toBe(defaultSHA);
      expect(
        (
          await o.db.client<
            Array<{ startSha: string }>
          >`SELECT meta->'branchCreate'->>'startSha' AS "startSha" FROM kabiro.change WHERE id=${change?.id ?? ""}`
        )[0]?.startSha,
      ).toBe(defaultSHA);
      expect((await ctrl.start(second, o.ctx.userId, appSecond.commission))?.id).toBe(change?.id);
    } finally {
      release.resolve();
      await Promise.allSettled([writer, starting]);
      await forge.stop(true);
    }
  });
}, 30_000);
