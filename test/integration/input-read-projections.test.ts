import { expect, test } from "bun:test";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  SYSTEM_SCOPE_PROJECT_ID,
} from "../../apps/kabiro/src/app/realtime/invalidation-hub";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/api";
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

    // 1. Monitoring incident emits inbox + system + inputs; lease-only updates stay silent.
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

    // Monitoring hook rate-limit ticks stay silent; config updates emit inbox + agents + system + inputs.
    await database.client`UPDATE kabiro.monitoring_hook
      SET received_count=received_count+1,received_window=now() WHERE id=${fixture.hookId}`;
    await Bun.sleep(100);
    expect(memberEvents).toEqual([]);
    await database.client`UPDATE kabiro.monitoring_hook
      SET name='Owned Autofix Renamed',version=version+1 WHERE id=${fixture.hookId}`;
    for (const scope of ["inbox", "agents", "system", "inputs"] as const) {
      expect(await waitForScope(memberEvents, projectId, scope)).toBeDefined();
    }
    clearAll();

    // 2. Deploy targets, deploy promotions and project.otel_topology emit system; system_layout stays silent.
    const targetId = crypto.randomUUID();
    const promotionId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.deploy_target(id,project_id,state,payload,created_by)
      VALUES(${targetId},${projectId},'active',${JSON.stringify({ secretRevisionId: "openbao-secret-ref" })}::jsonb,${fixture.userId})`;
    expect(await waitForScope(memberEvents, projectId, "system")).toBeDefined();
    clearAll();

    await database.client`INSERT INTO kabiro.deploy_promotion(id,project_id,target_id,active_key,state,payload,result,created_by)
      VALUES(${promotionId},${projectId},${targetId},${`active:${targetId}`},'succeeded',${JSON.stringify({ secret: "hidden" })}::jsonb,${JSON.stringify({ logs: "hidden" })}::jsonb,${fixture.userId})`;
    expect(await waitForScope(memberEvents, projectId, "system")).toBeDefined();
    clearAll();

    await database.client`UPDATE kabiro.project SET system_layout=${JSON.stringify({ nodes: [] })}::jsonb WHERE id=${projectId}`;
    await Bun.sleep(100);
    expect(memberEvents).toEqual([]);

    await database.client`UPDATE kabiro.project SET otel_topology=${JSON.stringify({ services: ["api"] })}::jsonb WHERE id=${projectId}`;
    expect(await waitForScope(memberEvents, projectId, "system")).toBeDefined();
    clearAll();

    // 3. Project agents, evals, studio runs vs production runs.
    const agentId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.project_agent(id,project_id,slug,name,created_by)
      VALUES(${agentId},${projectId},'triage','Triage',${fixture.userId})`;
    expect(await waitForScope(memberEvents, projectId, "agents")).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "system")).toBeDefined();
    clearAll();

    await database.client`INSERT INTO kabiro.project_agent_run(id,project_id,agent_id,source,kind,entity_name,status,input_text)
      VALUES(${crypto.randomUUID()},${projectId},${agentId},'studio','chat','triage','ok','studio prompt')`;
    expect(await waitForScope(memberEvents, projectId, "agents")).toBeDefined();
    await Bun.sleep(100);
    expect(memberEvents.some((e) => e.scope === "system" || e.scope === "inputs")).toBe(false);
    clearAll();

    const prodRunId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.project_agent_run(id,project_id,agent_id,source,kind,entity_name,status,input_text)
      VALUES(${prodRunId},${projectId},${agentId},'production','chat','triage','error','prod trace')`;
    expect(await waitForScope(memberEvents, projectId, "agents")).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "system")).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "inputs")).toBeDefined();
    clearAll();

    // Fast-path UPDATE checks: steps/output_text-only run update stays silent; feedback_score invalidates.
    await database.client`UPDATE kabiro.project_agent_run SET output_text='large body' WHERE id=${prodRunId}`;
    await Bun.sleep(100);
    expect(memberEvents).toEqual([]);
    await database.client`UPDATE kabiro.project_agent_run SET feedback_score=0.9 WHERE id=${prodRunId}`;
    expect(await waitForScope(memberEvents, projectId, "agents")).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "system")).toBeDefined();
    clearAll();

    // project_agent fast-path UPDATE: metadata/updated_at change invalidates without serializing fat JSONB.
    await database.client`UPDATE kabiro.project_agent SET name='Triage v2',updated_at=now() WHERE id=${agentId}`;
    expect(await waitForScope(memberEvents, projectId, "agents")).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "system")).toBeDefined();
    clearAll();

    // 4. Releases, project.release_grants and project_release.attempt updates emit releases.
    const releaseId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,created_by)
      VALUES(${releaseId},${projectId},${crypto.randomUUID()},'1.0.0',${"a".repeat(40)},'Owned release read',${fixture.userId})`;
    expect(await waitForScope(memberEvents, projectId, "releases")).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "system")).toBeDefined();
    clearAll();

    await database.client`UPDATE kabiro.project
      SET release_grants = ${JSON.stringify([
        {
          id: crypto.randomUUID(),
          activeKey: null,
          state: "active",
          name: "Owned grant",
          scope: "packages",
          username: "fr-owned",
          secretKey: `release-access/${projectId}/owned`,
          createdBy: fixture.userId,
          releaseId: null,
          replacesId: null,
          tokenId: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedAt: null,
          revokedAt: null,
        },
      ])}::jsonb
      WHERE id = ${projectId}`;
    expect(await waitForScope(memberEvents, projectId, "releases")).toBeDefined();
    clearAll();

    await database.client`UPDATE kabiro.project_release
      SET attempt = ${JSON.stringify({ id: releaseId, releaseId, state: "running" })}::jsonb
      WHERE id = ${releaseId}`;
    expect(await waitForScope(memberEvents, projectId, "releases")).toBeDefined();
    clearAll();

    // 5. MCP sources: personal items isolate to owner; project_grants notify granted project; system items notify all active users.
    const personalSource = await fixture.addSource("personal");
    expect(
      await waitForScope(memberEvents, SYSTEM_SCOPE_PROJECT_ID, "sources", SYSTEM_SCOPE_PROJECT_ID),
    ).toBeDefined();
    await Bun.sleep(100);
    expect(adminEvents.filter((e) => e.scope === "sources")).toEqual([]);
    expect(outsiderEvents.filter((e) => e.scope === "sources")).toEqual([]);
    clearAll();

    await database.client`UPDATE kabiro.library_item
      SET project_grants = jsonb_build_object(${projectId}::text, jsonb_build_object('credentialEpoch',${crypto.randomUUID()}::text,'grantedBy',${fixture.userId}::text,'grantedAt',now()::text))
      WHERE id = ${personalSource.id}`;
    expect(await waitForScope(memberEvents, projectId, "sources", projectId)).toBeDefined();
    expect(await waitForScope(memberEvents, projectId, "inputs", projectId)).toBeDefined();
    expect(await waitForScope(adminEvents, projectId, "sources", projectId)).toBeDefined();
    clearAll();

    await database.client`UPDATE kabiro.library_item SET cover_key='amber',cover_version=1,cover_updated_by=${fixture.userId}
      WHERE id=${source.id}`;
    expect(await waitForScope(memberEvents, projectId, "sources", projectId)).toBeDefined();
    clearAll();

    const systemMcpId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.library_item(id,kind,scope)
      VALUES(${systemMcpId},'mcp','system')`;
    expect(
      await waitForScope(memberEvents, SYSTEM_SCOPE_PROJECT_ID, "sources", SYSTEM_SCOPE_PROJECT_ID),
    ).toBeDefined();
    expect(
      await waitForScope(adminEvents, SYSTEM_SCOPE_PROJECT_ID, "sources", SYSTEM_SCOPE_PROJECT_ID),
    ).toBeDefined();
    clearAll();

    // 6. Personal coding sessions notify ONLY their owner with workspace resourceId (never sysAdmin or project lifecycle).
    const workspaceId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${workspaceId},${projectId},'personal',${fixture.userId},'main',${"a".repeat(40)},${fixture.userId})`;
    await database.client`INSERT INTO kabiro.workspace_coding_session(id,workspace_id,space,title,opencode_session_id,state,cached_messages)
      VALUES(${sessionId},${workspaceId},'system','Private session','ses_private_1','idle',${JSON.stringify([{ text: "private prompt" }])}::jsonb)`;
    expect(
      await waitForScope(memberEvents, projectId, "personal-coding", workspaceId),
    ).toBeDefined();
    await Bun.sleep(100);
    expect(adminEvents.filter((e) => e.scope === "personal-coding")).toEqual([]);
    expect(outsiderEvents.filter((e) => e.scope === "personal-coding")).toEqual([]);
    clearAll();

    await database.client`UPDATE kabiro.workspace_coding_session SET state='working',updated_at=now() WHERE id=${sessionId}`;
    expect(
      await waitForScope(memberEvents, projectId, "personal-coding", workspaceId),
    ).toBeDefined();
    clearAll();

    // Personal workspace runtime_attempt emits both lifecycle/inbox and personal-coding from a single trigger.
    await database.client`INSERT INTO kabiro.runtime_attempt
      (id,project_id,workspace_id,generation,revision,state,created_by,meta)
      VALUES(${crypto.randomUUID()},${projectId},${workspaceId},1,${"a".repeat(40)},'create-intended',${fixture.userId},
        jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text))`;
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
    for (const scope of ["inbox", "agents", "system", "releases", "inputs", "sources"] as const) {
      expect(await waitForScope(events, projectId, scope)).toBeDefined();
    }
    expect(
      rawPayloads.some((line) => {
        const parsed = JSON.parse(line) as { kind?: string; userId?: string };
        return parsed.kind === "auth" && parsed.userId === userId;
      }),
    ).toBe(true);
    const { memberships } = await planning.listProjects(userId);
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
