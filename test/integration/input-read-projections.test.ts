import { expect, test } from "bun:test";
import { zeroDrizzle } from "@rocicorp/zero/server/adapters/drizzle";
import { zeroQueries, zeroSchema } from "#zero-schema";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
} from "../../apps/kabiro/src/app/zero/invalidation-hub";
import { monitoringFixture } from "../fixtures/monitoring";

async function waitForScope(
  events: ReadInvalidationEvent[],
  projectId: string,
  scope: ReadInvalidationEvent["scope"],
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find((event) => event.projectId === projectId && event.scope === scope);
    if (found) return found;
    await Bun.sleep(20);
  }
  return undefined;
}

test("Zero synced queries isolate project, deploy, release, monitoring, library and personal scopes without leaking secrets", async () => {
  const fixture = await monitoringFixture();
  const { database, projectId, source } = fixture;
  const zero = zeroDrizzle(zeroSchema, database.db);
  const outsiderId = crypto.randomUUID();
  const contributorId = crypto.randomUUID();
  const managerId = crypto.randomUUID();
  const sysAdminId = crypto.randomUUID();
  const hub = createReadInvalidationHub(database);
  const events: ReadInvalidationEvent[] = [];
  const rawPayloads: string[] = [];
  const rawListener = database.coordination();
  let rawMeta: { unlisten(): Promise<void> } | undefined;
  try {
    for (const [id, name] of [
      [outsiderId, "Outsider"],
      [contributorId, "Contributor"],
      [managerId, "Project Manager"],
      [sysAdminId, "System Manager"],
    ] as const) {
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},${name},${`${id}@kabiro.test`})`;
    }
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES
        (${projectId},${fixture.userId},'developer',false,${fixture.userId}),
        (${projectId},${contributorId},'product-contributor',false,${fixture.userId}),
        (${projectId},${managerId},'product-contributor',true,${fixture.userId})
      ON CONFLICT (project_id, user_id) DO NOTHING`;
    rawMeta = await rawListener.listen("kabiro_read_invalidation", (payload) => {
      rawPayloads.push(payload);
    });
    const unsub = await hub.subscribe(fixture.userId, (event) => events.push(event));

    // Monitoring incident is readable via Zero without secret/blob columns; lease updates stay silent on SSE.
    const incidentId = await fixture.receive("owned-input-read");
    expect(await waitForScope(events, projectId, "inbox")).toBeDefined();
    events.length = 0;

    await database.client`UPDATE kabiro.monitoring_incident
      SET owner_token=${crypto.randomUUID()},owner_expires_at=now()+interval '1 minute' WHERE id=${incidentId}`;
    await Bun.sleep(100);
    expect(events).toEqual([]);

    const memberIncidents = await zero.run(
      zeroQueries.monitoring.incidentsByProject.fn({
        args: { projectId },
        ctx: { userId: fixture.userId, systemManager: false },
      }),
    );
    expect(memberIncidents.map((row) => row.id)).toContain(incidentId);
    expect(memberIncidents[0]).not.toHaveProperty("ownerToken");
    expect(memberIncidents[0]).not.toHaveProperty("meta");
    expect(memberIncidents[0]).not.toHaveProperty("modelConnection");
    expect(memberIncidents[0]).not.toHaveProperty("context");
    expect(
      await zero.run(
        zeroQueries.monitoring.incidentsByProject.fn({
          args: { projectId },
          ctx: { userId: outsiderId, systemManager: false },
        }),
      ),
    ).toEqual([]);

    // Deploy targets and promotions are strictly gated to developer / project manager / system manager.
    const targetId = crypto.randomUUID();
    const promotionId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.deploy_target(id,project_id,state,payload,created_by)
      VALUES(${targetId},${projectId},'active',${JSON.stringify({ secretRevisionId: "openbao-secret-ref" })}::jsonb,${fixture.userId})`;
    await database.client`INSERT INTO kabiro.deploy_promotion(id,project_id,target_id,active_key,state,payload,result,created_by)
      VALUES(${promotionId},${projectId},${targetId},${`active:${targetId}`},'succeeded',${JSON.stringify({ secret: "hidden" })}::jsonb,${JSON.stringify({ logs: "hidden" })}::jsonb,${fixture.userId})`;

    const devTargets = await zero.run(
      zeroQueries.deploy.targetsByProject.fn({
        args: { projectId },
        ctx: { userId: fixture.userId, systemManager: false },
      }),
    );
    expect(devTargets.map((row) => row.id)).toEqual([targetId]);
    expect(devTargets[0]).not.toHaveProperty("payload");
    expect(JSON.stringify(devTargets)).not.toContain("openbao-secret-ref");

    expect(
      await zero.run(
        zeroQueries.deploy.targetsByProject.fn({
          args: { projectId },
          ctx: { userId: managerId, systemManager: false },
        }),
      ),
    ).toHaveLength(1);
    expect(
      await zero.run(
        zeroQueries.deploy.targetsByProject.fn({
          args: { projectId },
          ctx: { userId: contributorId, systemManager: false },
        }),
      ),
    ).toEqual([]);
    expect(
      await zero.run(
        zeroQueries.deploy.promotionsByProject.fn({
          args: { projectId },
          ctx: { userId: contributorId, systemManager: false },
        }),
      ),
    ).toEqual([]);
    const devPromotions = await zero.run(
      zeroQueries.deploy.promotionsByProject.fn({
        args: { projectId },
        ctx: { userId: fixture.userId, systemManager: false },
      }),
    );
    expect(devPromotions.map((row) => row.id)).toEqual([promotionId]);
    expect(devPromotions[0]).not.toHaveProperty("payload");
    expect(devPromotions[0]).not.toHaveProperty("result");
    expect(devPromotions[0]).not.toHaveProperty("activeKey");

    // Library items & choices never leak another user's personal items even to systemManager.
    const personalSource = await fixture.addSource("personal");
    const ownerItems = await zero.run(
      zeroQueries.library.itemsByProject.fn({
        args: { projectId },
        ctx: { userId: fixture.userId, systemManager: false },
      }),
    );
    expect(ownerItems.map((row) => row.id)).toContain(source.id);
    expect(ownerItems.map((row) => row.id)).toContain(personalSource.id);
    expect(ownerItems[0]).not.toHaveProperty("secretKey");
    expect(ownerItems[0]).not.toHaveProperty("projectGrants");

    const adminItems = await zero.run(
      zeroQueries.library.itemsByProject.fn({
        args: { projectId },
        ctx: { userId: sysAdminId, systemManager: true },
      }),
    );
    expect(adminItems.map((row) => row.id)).toContain(source.id);
    expect(adminItems.map((row) => row.id)).not.toContain(personalSource.id);

    // Personal coding sessions and inbox receipts never leak across users even to systemManager.
    const workspaceId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${workspaceId},${projectId},'personal',${fixture.userId},'main',${"a".repeat(40)},${fixture.userId})`;
    await database.client`INSERT INTO kabiro.workspace_coding_session(id,workspace_id,space,title,opencode_session_id,state,cached_messages)
      VALUES(${sessionId},${workspaceId},'system','Private session','ses_private_1','idle',${JSON.stringify([{ text: "private prompt" }])}::jsonb)`;
    await database.client`INSERT INTO kabiro.inbox_receipt(user_id,item_id,archived)
      VALUES(${fixture.userId},'item-1',false)`;

    const ownerSessions = await zero.run(
      zeroQueries.coding.personalSessionsByProject.fn({
        args: { projectId },
        ctx: { userId: fixture.userId, systemManager: false },
      }),
    );
    expect(ownerSessions.map((row) => row.id)).toEqual([sessionId]);
    expect(ownerSessions[0]).not.toHaveProperty("cachedMessages");
    expect(
      await zero.run(
        zeroQueries.coding.personalSessionsByProject.fn({
          args: { projectId },
          ctx: { userId: sysAdminId, systemManager: true },
        }),
      ),
    ).toEqual([]);
    expect(
      await zero.run(
        zeroQueries.inbox.myReceipts.fn({
          args: undefined,
          ctx: { userId: sysAdminId, systemManager: true },
        }),
      ),
    ).toEqual([]);

    // Releases are readable by project members via Zero.
    const releaseId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,created_by)
      VALUES(${releaseId},${projectId},${crypto.randomUUID()},'1.0.0',${"a".repeat(40)},'Owned release read',${fixture.userId})`;
    const releases = await zero.run(
      zeroQueries.releases.byProject.fn({
        args: { projectId },
        ctx: { userId: fixture.userId, systemManager: false },
      }),
    );
    expect(releases.map((row) => row.id)).toEqual([releaseId]);

    const joined = rawPayloads.join("\n");
    expect(joined).not.toContain("Invoice exception");
    expect(joined).not.toContain("src/invoice.ts");
    expect(joined).not.toContain("openbao-secret-ref");

    unsub();
  } finally {
    await rawMeta?.unlisten().catch(() => {
      /* Ignore cleanup error during test teardown. */
    });
    await rawListener.end({ timeout: 1 }).catch(() => {
      /* Ignore cleanup error during test teardown. */
    });
    await hub.close();
    await fixture.dispose();
  }
}, 60_000);

test("Project authority changes emit auth invalidation and sync membership via Zero without leaking member identity", async () => {
  const fixture = await monitoringFixture();
  const { database, projectId } = fixture;
  const zero = zeroDrizzle(zeroSchema, database.db);
  const hub = createReadInvalidationHub(database);
  const userId = crypto.randomUUID();
  const events: ReadInvalidationEvent[] = [];
  const rawPayloads: string[] = [];
  const rawListener = database.coordination();
  let rawMeta: { unlisten(): Promise<void> } | undefined;
  try {
    await database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${userId},'Owned Project manager',${`${userId}@kabiro.test`})`;
    await database.client`INSERT INTO kabiro.project_membership
      (project_id,user_id,role,manage_project,updated_by)
      VALUES(${projectId},${userId},'product-contributor',true,${fixture.userId})`;
    expect((await fixture.controller.view(projectId, userId)).canManage).toBe(true);

    rawMeta = await rawListener.listen("kabiro_read_invalidation", (payload) => {
      rawPayloads.push(payload);
    });
    const unsub = await hub.subscribe(userId, (event) => events.push(event));

    await database.client`UPDATE kabiro.project_membership SET manage_project=false
      WHERE project_id=${projectId} AND user_id=${userId}`;
    expect(await waitForScope(events, projectId, "inbox")).toBeDefined();
    expect(
      rawPayloads.some((line) => {
        const parsed = JSON.parse(line) as { kind?: string; userId?: string };
        return parsed.kind === "auth" && parsed.userId === userId;
      }),
    ).toBe(true);
    const memberships = await zero.run(
      zeroQueries.memberships.list.fn({
        args: undefined,
        ctx: { userId, systemManager: false },
      }),
    );
    expect(memberships.find((row) => row.projectId === projectId)?.manageProject).toBe(false);
    expect((await fixture.controller.view(projectId, userId)).canManage).toBe(false);
    events.length = 0;

    await expect(
      database.client.begin(async (sql) => {
        await sql`UPDATE kabiro.project_membership SET manage_project=true
          WHERE project_id=${projectId} AND user_id=${userId}`;
        throw new Error("Owned permission rollback");
      }),
    ).rejects.toThrow("Owned permission rollback");
    await Bun.sleep(100);
    expect(events).toEqual([]);

    await database.client`UPDATE kabiro.project_membership SET role=role
      WHERE project_id=${projectId} AND user_id=${userId}`;
    await Bun.sleep(100);
    expect(events).toEqual([]);

    // Scope notifications themselves remain shared and do not leak member identity.
    const scopePayloads = rawPayloads.filter(
      (line) => (JSON.parse(line) as { kind?: string }).kind !== "auth",
    );
    expect(scopePayloads.join("\n")).not.toContain(userId);
    unsub();
  } finally {
    await rawMeta?.unlisten().catch(() => {
      /* Ignore cleanup error during test teardown. */
    });
    await rawListener.end({ timeout: 1 }).catch(() => {
      /* Ignore cleanup error during test teardown. */
    });
    await hub.close();
    await fixture.dispose();
  }
}, 60_000);
