import { expect, test } from "bun:test";
import {
  mcpSourceInvalidationEvents,
  membershipInvalidationEvents,
  notifyInvalidation,
  notifyPersonalWorkspaceInvalidation,
  notifyRuntimeAttemptById,
} from "#db/invalidation";
import { recordAgentRun } from "../../apps/kabiro/src/agents/studio/controller-views";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  SYSTEM_SCOPE_PROJECT_ID,
} from "../../apps/kabiro/src/app/realtime/invalidation-hub";
import { saveLibraryCoverIn } from "../../apps/kabiro/src/integrations/library-covers/store";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/api";
import { createMembershipCommands } from "../../apps/kabiro/src/platform/access/service";
import { monitoringFixture } from "../fixtures/monitoring";

async function waitForScope(
  events: ReadInvalidationEvent[],
  projectId: string,
  scope: ReadInvalidationEvent["scope"],
  resourceId?: string,
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(
      (event) =>
        event.projectId === projectId &&
        event.scope === scope &&
        (resourceId === undefined || event.resourceId === resourceId),
    );
    if (found) return found;
    await Bun.sleep(20);
  }
  return undefined;
}

test("SSE read invalidations cover agents, system, releases, inputs, sources and personal-coding with audience isolation and no secret leakage", async () => {
  const fixture = await monitoringFixture();
  const { database, projectId, source } = fixture;
  const outsiderId = crypto.randomUUID();
  const sysAdminId = crypto.randomUUID();
  const hub = createReadInvalidationHub(database);
  const memberEvents: ReadInvalidationEvent[] = [];
  const outsiderEvents: ReadInvalidationEvent[] = [];
  const adminEvents: ReadInvalidationEvent[] = [];
  const rawPayloads: string[] = [];
  const rawListener = database.coordination();
  let rawMeta: { unlisten(): Promise<void> } | undefined;
  const clearAll = () => {
    memberEvents.length = 0;
    outsiderEvents.length = 0;
    adminEvents.length = 0;
  };
  try {
    for (const [id, name] of [
      [outsiderId, "Outsider"],
      [sysAdminId, "System Manager"],
    ] as const) {
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},${name},${`${id}@kabiro.test`})`;
    }
    await database.client`INSERT INTO kabiro.account_access(user_id,administrator_since)
      VALUES(${outsiderId},NULL),(${sysAdminId},now())
      ON CONFLICT (user_id) DO UPDATE SET administrator_since = EXCLUDED.administrator_since`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES(${projectId},${fixture.userId},'developer',false,${fixture.userId})
      ON CONFLICT (project_id, user_id) DO NOTHING`;

    rawMeta = await rawListener.listen("kabiro_read_invalidation", (payload) => {
      rawPayloads.push(payload);
    });
    const unsubMember = await hub.subscribe(fixture.userId, (event) => memberEvents.push(event));
    const unsubOutsider = await hub.subscribe(outsiderId, (event) => outsiderEvents.push(event));
    const unsubAdmin = await hub.subscribe(sysAdminId, (event) => adminEvents.push(event));

    // 1. Monitoring incident intake emits inbox + system + inputs; lease-only updates stay silent.
    const incidentId = await fixture.receive("owned-input-read");
    expect(await waitForScope(memberEvents, projectId, "inbox")).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "system")).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "inputs")).toBeDefined();
    await Bun.sleep(100);
    expect(outsiderEvents).toEqual([]);
    clearAll();

    await database.client`UPDATE kabiro.monitoring_incident
      SET owner_token=${crypto.randomUUID()},owner_expires_at=now()+interval '1 minute' WHERE id=${incidentId}`;
    await Bun.sleep(100);
    expect(memberEvents).toEqual([]);

    // Monitoring hook config save emits inbox + agents + system + inputs.
    await fixture.controller.save(projectId, fixture.userId, {
      id: fixture.hookId,
      commandId: crypto.randomUUID(),
      expectedVersion: 1,
      name: "Owned Autofix Renamed",
      connectionIds: [source.id],
      enabled: true,
      delegation: "application-fix-and-delivery",
    });
    for (const scope of ["inbox", "agents", "system", "inputs"] as const) {
      expect(await waitForScope(memberEvents, projectId, scope)).toBeDefined();
    }
    clearAll();

    // 2. Studio runs emit agents only; production runs emit agents + system + inputs.
    const agentId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.project_agent(id,project_id,slug,name,created_by)
      VALUES(${agentId},${projectId},'triage','Triage',${fixture.userId})`;
    await recordAgentRun(database.db, {
      projectId,
      agentId,
      threadId: null,
      kind: "chat",
      entityName: "triage",
      status: "ok",
      inputText: "studio prompt",
      outputText: "studio output",
      errorMessage: null,
      modelId: "test-model",
      durationMs: 10,
      inputTokens: 1,
      outputTokens: 1,
      steps: [],
      createdBy: fixture.userId,
    });
    expect(await waitForScope(memberEvents, projectId, "agents")).toBeDefined();
    await Bun.sleep(100);
    expect(memberEvents.some((e) => e.scope === "system" || e.scope === "inputs")).toBe(false);
    clearAll();

    await database.client.begin(async (tx) => {
      await tx`INSERT INTO kabiro.project_agent_run(id,project_id,agent_id,source,kind,entity_name,status,input_text)
        VALUES(${crypto.randomUUID()},${projectId},${agentId},'production','chat','triage','error','prod trace')`;
      await notifyInvalidation(tx, [
        { projectId, scope: "agents" },
        { projectId, scope: "system" },
        { projectId, scope: "inputs" },
      ]);
    });
    expect(await waitForScope(memberEvents, projectId, "agents")).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "system")).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "inputs")).toBeDefined();
    clearAll();

    // 3. MCP sources: personal items isolate to owner; project_grants notify granted project; cover saves notify project sources; system items notify all active users.
    const personalSource = await fixture.addSource("personal");
    expect(
      await waitForScope(memberEvents, SYSTEM_SCOPE_PROJECT_ID, "sources", SYSTEM_SCOPE_PROJECT_ID),
    ).toBeDefined();
    await Bun.sleep(100);
    expect(adminEvents.filter((e) => e.scope === "sources")).toEqual([]);
    expect(outsiderEvents.filter((e) => e.scope === "sources")).toEqual([]);
    clearAll();

    await database.client.begin(async (tx) => {
      await tx`UPDATE kabiro.library_item
        SET project_grants = jsonb_build_object(${projectId}::text, jsonb_build_object('credentialEpoch',${crypto.randomUUID()}::text,'grantedBy',${fixture.userId}::text,'grantedAt',now()::text))
        WHERE id = ${personalSource.id}`;
      await notifyInvalidation(
        tx,
        mcpSourceInvalidationEvents({
          scope: "personal",
          ownerId: fixture.userId,
          grantedProjectIds: [projectId],
        }),
      );
    });
    expect(await waitForScope(memberEvents, projectId, "sources", projectId)).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "inputs", projectId)).toBeDefined();
    expect(await waitForScope(adminEvents, projectId, "sources", projectId)).toBeDefined();
    clearAll();

    await database.client.begin((tx) =>
      saveLibraryCoverIn(
        tx,
        "mcp",
        { libraryId: source.id, key: "folded-planes", expectedVersion: 1 },
        fixture.userId,
      ),
    );
    expect(await waitForScope(memberEvents, projectId, "sources", projectId)).toBeDefined();
    clearAll();

    await notifyInvalidation(database.db, mcpSourceInvalidationEvents({ scope: "system" }));
    expect(
      await waitForScope(memberEvents, SYSTEM_SCOPE_PROJECT_ID, "sources", SYSTEM_SCOPE_PROJECT_ID),
    ).toBeDefined();
    expect(
      await waitForScope(adminEvents, SYSTEM_SCOPE_PROJECT_ID, "sources", SYSTEM_SCOPE_PROJECT_ID),
    ).toBeDefined();
    clearAll();

    // 4. Personal coding workspaces notify ONLY their owner with workspace resourceId (never sysAdmin).
    const workspaceId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${workspaceId},${projectId},'personal',${fixture.userId},'main',${"a".repeat(40)},${fixture.userId})`;
    await notifyPersonalWorkspaceInvalidation(database.db, { workspaceId });
    expect(
      await waitForScope(memberEvents, projectId, "personal-coding", workspaceId),
    ).toBeDefined();
    await Bun.sleep(100);
    expect(adminEvents.filter((e) => e.scope === "personal-coding")).toEqual([]);
    expect(outsiderEvents.filter((e) => e.scope === "personal-coding")).toEqual([]);
    clearAll();

    // Personal workspace runtime_attempt emits both lifecycle/inbox and personal-coding.
    await database.client`INSERT INTO kabiro.runtime_attempt
      (id,project_id,workspace_id,generation,revision,state,created_by,meta)
      VALUES(${attemptId},${projectId},${workspaceId},1,${"a".repeat(40)},'create-intended',${fixture.userId},
        jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text))`;
    await notifyRuntimeAttemptById(database.db, attemptId);
    expect(await waitForScope(memberEvents, projectId, "lifecycle")).toBeDefined();
    expect(
      await waitForScope(memberEvents, projectId, "personal-coding", workspaceId),
    ).toBeDefined();
    await Bun.sleep(100);
    expect(adminEvents.filter((e) => e.scope === "personal-coding")).toEqual([]);

    const joined = rawPayloads.join("\n");
    expect(joined).not.toContain("Invoice exception");
    expect(joined).not.toContain("src/invoice.ts");
    expect(joined).not.toContain("openbao-secret-ref");
    expect(joined).not.toContain("private prompt");

    unsubMember();
    unsubOutsider();
    unsubAdmin();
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

test("Project authority changes emit auth and settings invalidations and reflect updated membership without leaking member identity", async () => {
  const fixture = await monitoringFixture();
  const { database, projectId } = fixture;
  const planning = createPlanningService(database);
  const memberships = createMembershipCommands(database);
  const hub = createReadInvalidationHub(database);
  const userId = crypto.randomUUID();
  const events: ReadInvalidationEvent[] = [];
  const rawPayloads: string[] = [];
  const rawListener = database.coordination();
  let rawMeta: { unlisten(): Promise<void> } | undefined;
  try {
    const userEmail = `${userId}@kabiro.test`;
    await database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${userId},'Owned Project manager',${userEmail})`;
    await database.client`INSERT INTO kabiro.project_membership
      (project_id,user_id,role,manage_project,updated_by)
      VALUES(${projectId},${userId},'product-contributor',true,${fixture.userId}),
        (${projectId},${fixture.userId},'developer',true,${fixture.userId})
      ON CONFLICT (project_id, user_id) DO UPDATE SET manage_project = EXCLUDED.manage_project`;
    expect((await fixture.controller.view(projectId, userId)).canManage).toBe(true);

    rawMeta = await rawListener.listen("kabiro_read_invalidation", (payload) => {
      rawPayloads.push(payload);
    });
    const unsub = await hub.subscribe(userId, (event) => events.push(event));

    await memberships.change({
      projectID: projectId,
      actorID: fixture.userId,
      target: { email: userEmail, role: "product-contributor", manageProject: false },
    });
    for (const scope of ["inbox", "agents", "system", "releases", "inputs", "sources"] as const) {
      expect(await waitForScope(events, projectId, scope)).toBeDefined();
    }
    expect(
      rawPayloads.some((line) => {
        const parsed = JSON.parse(line) as { kind?: string; userId?: string };
        return parsed.kind === "auth" && parsed.userId === userId;
      }),
    ).toBe(true);
    const { memberships: listed } = await planning.listProjects(userId);
    expect(listed.find((row) => row.projectId === projectId)?.manageProject).toBe(false);
    expect((await fixture.controller.view(projectId, userId)).canManage).toBe(false);
    events.length = 0;

    // Rolled-back membership notification never escapes the transaction.
    await expect(
      database.client.begin(async (sql) => {
        await sql`UPDATE kabiro.project_membership SET manage_project=true
          WHERE project_id=${projectId} AND user_id=${userId}`;
        await notifyInvalidation(sql, membershipInvalidationEvents(projectId, userId));
        throw new Error("Owned permission rollback");
      }),
    ).rejects.toThrow("Owned permission rollback");
    await Bun.sleep(100);
    expect(events).toEqual([]);

    // No-op membership save emits nothing.
    await memberships.change({
      projectID: projectId,
      actorID: fixture.userId,
      target: { email: userEmail, role: "product-contributor", manageProject: false },
    });
    await Bun.sleep(100);
    expect(events).toEqual([]);

    // Shared scope notifications themselves remain shared and do not leak member identity.
    const scopePayloads = rawPayloads.filter((line) => {
      const parsed = JSON.parse(line) as { kind?: string; scope?: string };
      return parsed.kind !== "auth" && parsed.scope !== "projects";
    });
    expect(scopePayloads.length).toBeGreaterThan(0);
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
