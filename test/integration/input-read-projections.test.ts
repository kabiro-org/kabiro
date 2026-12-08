import { expect, test } from "bun:test";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
} from "../../apps/kabiro/src/zero/invalidation-hub";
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

test("Input activity and shared source metadata invalidate independently without replicating private contents", async () => {
  const fixture = await monitoringFixture();
  const { database, projectId, source } = fixture;
  const hub = createReadInvalidationHub(database);
  const events: ReadInvalidationEvent[] = [];
  const outsiderEvents: ReadInvalidationEvent[] = [];
  const rawPayloads: string[] = [];
  const outsiderId = crypto.randomUUID();
  const rawListener = database.coordination();
  let rawMeta: { unlisten(): Promise<void> } | undefined;
  try {
    await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${outsiderId},'Outsider',${`${outsiderId}@kabiro.test`})`;
    rawMeta = await rawListener.listen("kabiro_read_invalidation", (payload) => {
      rawPayloads.push(payload);
    });
    const unsub = await hub.subscribe(fixture.userId, (event) => events.push(event));
    const unsubOutsider = await hub.subscribe(outsiderId, (event) => outsiderEvents.push(event));

    const incident = await fixture.receive("owned-input-read");
    expect(await waitForScope(events, projectId, "inputs")).toBeDefined();
    expect(events.some((event) => event.scope === "sources")).toBe(false);
    events.length = 0;

    // Lease-only incident update must not trigger invalidation.
    await database.client`UPDATE kabiro.monitoring_incident
      SET owner_token=${crypto.randomUUID()},owner_expires_at=now()+interval '1 minute' WHERE id=${incident}`;
    await Bun.sleep(100);
    expect(events).toEqual([]);

    // Shared MCP connection version update invalidates sources without invalidating inputs.
    await database.client`UPDATE kabiro.library_item SET connection_version=connection_version+1 WHERE kind='mcp' AND id=${source.id}`;
    expect(await waitForScope(events, projectId, "sources")).toBeDefined();
    expect(events.some((event) => event.scope === "inputs")).toBe(false);
    events.length = 0;

    // Personal MCP source never invalidates shared Project sources.
    await fixture.addSource("personal");
    await Bun.sleep(100);
    expect(events.filter((event) => event.scope === "sources")).toEqual([]);

    // Rolled-back hook update never emits invalidation.
    await expect(
      database.client.begin(async (sql) => {
        await sql`UPDATE kabiro.monitoring_hook SET name='Rolled back' WHERE id=${fixture.hookId}`;
        throw new Error("owned rollback");
      }),
    ).rejects.toThrow("owned rollback");
    await Bun.sleep(100);
    expect(events.filter((event) => event.scope === "inputs")).toEqual([]);

    // Non-members never receive project invalidations.
    expect(outsiderEvents).toEqual([]);

    // Release attempt invalidates releases scope without leaking secrets.
    const release = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.project_release
      (id,project_id,command_id,version,commit_sha,notes,created_by)
      VALUES(${release},${projectId},${crypto.randomUUID()},'1.0.0',${"a".repeat(40)},'Owned release read',${fixture.userId})`;
    expect(await waitForScope(events, projectId, "releases")).toBeDefined();
    events.length = 0;

    const attemptID = crypto.randomUUID(),
      attemptCommandID = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.operation
      (id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,created_by)
      VALUES(${attemptID},'releases.attempt','project_release',${release},
        ${`releases.attempt:${attemptCommandID}`},${`releases.attempt.ordinal:${release}:1`},'pending',
        ${JSON.stringify({
          id: attemptID,
          releaseId: release,
          commandId: attemptCommandID,
          ordinal: 1,
          dispatchIntendedAt: null,
          runId: null,
          runnerId: null,
          runnerUuid: null,
          runnerToken: "owned-private-runner-token",
          jobHandle: null,
          runtimeAttemptId: null,
          cleanedAt: null,
        })}::jsonb,${fixture.userId})`;
    expect(await waitForScope(events, projectId, "releases")).toBeDefined();

    const joined = rawPayloads.join("\n");
    expect(joined).not.toContain("Invoice exception");
    expect(joined).not.toContain("src/invoice.ts");
    expect(joined).not.toContain("secret");
    expect(joined).not.toContain("owned-private-runner-token");

    unsub();
    unsubOutsider();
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

test("Project authority changes invalidate Inputs, sources and Releases without polling or private contents", async () => {
  const fixture = await monitoringFixture();
  const { database, projectId } = fixture;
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
    for (const scope of ["inputs", "sources", "releases"] as const) {
      expect(await waitForScope(events, projectId, scope)).toBeDefined();
    }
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
