import { expect } from "bun:test";
import { createHash } from "node:crypto";
import type { Sql } from "postgres";
import type { createDatabase, DatabaseTransaction } from "#db/client";
import { ticketWorkspaceIdentity } from "#domain/digests";
import { canonicalRequirementContent } from "#domain/requirement";
import { runtimeIdentity } from "#domain/runtime";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { freezeRuntimeEnvironment } from "../../apps/kabiro/src/coding/environments/runtime";
import { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import { createChangeWriterController } from "../../apps/kabiro/src/coding/writer/writer-controller";
import upstream from "../../upstream.json";
import { kabiroProcess } from "./kabiro-process";
import { fixtureValue } from "./value";

const { KABIRO_AGENT_MODEL_ID } = process.env;
export const buildModelID = KABIRO_AGENT_MODEL_ID ?? "kabiro-coding-model";

// Owned transport fixtures opt out of starter defaults through canonical Project choices.
export async function disableStarterSkillsIn(
  sql: DatabaseTransaction,
  userID: string,
  projectID: string,
  database: ReturnType<typeof createDatabase>,
) {
  const skills = createSkillController(database);
  const view = await skills.getLibraryIn(sql, userID, projectID);
  for (const choice of view.choices.filter(
    (item) => item.scope === "system" && item.state === "enable",
  ))
    await sql`INSERT INTO kabiro.library_choice(
        id,kind,library_id,scope,context_id,user_id,role,state,revision_id,version,created_by)
      VALUES(${crypto.randomUUID()},'skill',${choice.libraryId},'project',${projectID},
        '00000000-0000-0000-0000-000000000000',${choice.role},'disable',${choice.revisionId},1,${userID})
      ON CONFLICT (kind, library_id, scope, context_id, user_id, role) DO NOTHING`;
}

// Actual controller, published OpenCode client and PostgreSQL. External acceptance is injected.
export async function fixture(
  canonical = canonicalRequirementContent({
    summary: "Owned Build regression",
    acceptanceCriteria: ["A bounded local check passes"],
    nonGoals: [],
  }),
  baseSHA = "a".repeat(40),
  externalDatabase?: ReturnType<typeof createDatabase>,
  connector?: string | { runtime: "deferred-native" },
  approvalSetup?: (
    sql: DatabaseTransaction,
    context: { userID: string; projectID: string; ticketID: string },
  ) => Promise<{ incidentID: string; policyID: string }>,
  environmentSetup?: (
    sql: DatabaseTransaction,
    context: { userID: string; projectID: string },
  ) => Promise<void>,
) {
  const host = externalDatabase ? undefined : await kabiroProcess();
  const database = externalDatabase ?? fixtureValue(host, "host").connect();
  const userID = crypto.randomUUID();
  const projectID = crypto.randomUUID();
  const ticketID = crypto.randomUUID();
  const revisionID = crypto.randomUUID();
  const approvalID = crypto.randomUUID();
  const changeID = crypto.randomUUID();
  const workspaceID = ticketWorkspaceIdentity(changeID).workspaceID;
  const attemptID = runtimeIdentity(workspaceID, 1).attemptID;
  const suffix = projectID.replaceAll("-", "").slice(0, 12);
  const deferredRuntime = typeof connector === "object";
  const sessionID = deferredRuntime
    ? `ses_kabiro_${changeID.replaceAll("-", "")}`
    : `ses_owned_${suffix}`;
  const connectorHash =
    typeof connector === "string"
      ? createHash("sha256").update(connector).digest("hex")
      : undefined;
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries({
    KABIRO_FORGEJO_API_URL: "https://owned-build.kabiro.invalid/api/v1/",
    KABIRO_FORGEJO_PUBLIC_URL: "https://owned-build.kabiro.invalid",
  })) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  function restoreEnvironment() {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  await database.client
    .begin(async (sql) => {
      if (host) {
        await sql`INSERT INTO auth."user"(id, name, email, email_verified) VALUES (${host.id}, 'Owned fixture administrator', ${`fixture-admin-${host.id}@kabiro.local`}, true)`;
        await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${host.id}`;
      }
      await sql`INSERT INTO auth."user"(id, name, email, email_verified)
      VALUES (${userID}, 'Owned Build Admission', ${`build-turn-${suffix}@kabiro.local`}, true)`;
      await sql`INSERT INTO kabiro.project(id, slug, name, repository_url, default_branch, actor_template_path, created_by)
      VALUES (${projectID}, ${`build-turn-${suffix}`}, 'Owned Build Admission',
        'https://owned-build.kabiro.invalid/owned/owned-build.git', 'main', '.kabiro/actor-template.json', ${userID})`;
      await sql`INSERT INTO kabiro.project_membership(project_id, user_id, role, updated_by)
        VALUES (${projectID}, ${userID}, 'developer', ${userID})`;
      if (host) await disableStarterSkillsIn(sql, userID, projectID, database);
      await sql`INSERT INTO kabiro.ticket(id, project_id, title, created_by)
      VALUES (${ticketID}, ${projectID}, 'Owned Build regression', ${userID})`;
      await sql`INSERT INTO kabiro.requirement_revision(id, ticket_id, ordinal, canonical_content, content_digest, created_by)
      VALUES (${revisionID}, ${ticketID}, 1, ${canonical}, ${createHash("sha256").update(canonical).digest("hex")}, ${userID})`;
      const basis = await approvalSetup?.(sql, { userID, projectID, ticketID });
      await environmentSetup?.(sql, { userID, projectID });
      await sql`UPDATE kabiro.ticket
        SET requirement_approval_id = ${approvalID},
            approved_requirement_revision_id = ${revisionID},
            requirement_approved_by = ${userID},
            requirement_approved_at = now(),
            approved_monitoring_incident_id = ${basis?.incidentID ?? null},
            approved_monitoring_policy_id = ${basis?.policyID ?? null}
        WHERE id = ${ticketID}`;
      await sql`INSERT INTO kabiro.change(id, project_id, ticket_id, requirement_approval_id, branch_name, base_sha, state, created_by)
        VALUES (${changeID}, ${projectID}, ${ticketID}, ${approvalID}, ${`kabiro/change-${suffix}`}, ${baseSHA}, 'active', ${userID})`;
      await sql`INSERT INTO kabiro.development_workspace(id, project_id, kind, ticket_id, change_id,
      source_branch, source_revision, created_by)
      VALUES (${workspaceID}, ${projectID}, 'ticket', ${ticketID}, ${changeID}, ${`kabiro/change-${suffix}`},
        ${baseSHA}, ${userID})`;
      if (deferredRuntime) {
        await sql`INSERT INTO kabiro.operation(
          id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload,result,created_by,completed_at)
          VALUES(${crypto.randomUUID()},'delivery.branch_create','change',${changeID},
            ${`delivery.branch_create:change:${changeID}:create-branch`},NULL,'succeeded',
            ${JSON.stringify({
              changeId: changeID,
              repositoryOwner: "owned",
              repositoryName: "owned-build",
              branchName: `kabiro/change-${suffix}`,
              startSha: baseSHA,
              attemptCount: 1,
              leaseGeneration: 1,
              reconcileAfter: null,
            })}::jsonb,
            ${JSON.stringify({ observedHeadSha: baseSHA })}::jsonb,${userID},now())`;
        return;
      }
      // Controlled ready state only. No native Create has been dispatched.
      await sql`INSERT INTO kabiro.runtime_attempt(id, project_id, change_id, workspace_id, generation, revision, state, created_by, atespace, meta)
        VALUES (${attemptID}, ${projectID}, ${changeID}, ${workspaceID}, 1, ${baseSHA}, 'create-intended', ${userID}, ${`fa-${attemptID.replaceAll("-", "")}`},
          jsonb_build_object(
            'parentConnectorTokenHash', ${connectorHash ?? "b".repeat(64)}::text,
            'createIntendedAt', now()::text,
            'actorName', ${`runtime-${attemptID.replaceAll("-", "")}`}::text,
            'bindingIntent', '{"connectorURL":"wss://owned-build.kabiro.invalid/internal/runtime-connect","egressHosts":[]}'::jsonb
          ))`;
      await freezeRuntimeEnvironment(sql, attemptID);
      await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${attemptID}`;
      await sql`UPDATE kabiro.change SET runtime_attempt_id = ${attemptID},
        session_runtime_attempt_id = ${attemptID}, opencode_session_id = ${sessionID},
        session_state = 'committed',
        session_created_by = ${userID}, session_updated_at = now(),
        meta = meta || jsonb_build_object(
          'sessionNativeSessionConfirmedAt', now()::text,
          'sessionCreatedAt', now()::text
        )
        WHERE id = ${changeID}`;
    })
    .catch(async (cause: unknown) => {
      try {
        await database.client.end();
        await host?.dispose();
      } finally {
        restoreEnvironment();
      }
      throw cause;
    });
  let requested = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  let payloadStart = 0;
  let acceptedPrompts = 0;
  let loseResponse = true;
  let statusReads = 0;
  let finished = false;
  let completionText = [
    "```kabiro-build-result",
    JSON.stringify({
      status: "ready",
      summary: "Owned fixture implementation and checks completed.",
      criteria: (JSON.parse(canonical) as { acceptanceCriteria: string[] }).acceptanceCriteria.map(
        (_criterion, index) => ({
          criterion: index + 1,
          evidence: "Controlled fixture acceptance.",
        }),
      ),
      checks: [{ command: "owned-fixture-check", passed: true }],
      remaining: [],
    }),
    "```",
  ].join("\n");
  let interruptRequests = 0;
  const commitCalls: string[] = [];
  const payloads: unknown[] = [];
  const cancelledInputs = new Set<string>();
  let installedSkills: string[] = [];
  const nativeInstructions = new Map<string, unknown>();
  const nativeMCPServers = new Set<string>();
  const nativeSessions = new Set([sessionID]);
  const nativePermissions = new Map<
    string,
    Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>
  >();
  const hub = new RuntimeHub(async () => {});
  const activityStreams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const publishActivity = () => {
    const frame = new TextEncoder().encode(
      `data: ${JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: "server.connected", data: {} })}\n\n`,
    );
    for (const stream of activityStreams) stream.enqueue(frame);
  };
  hub.connected = () => true;
  hub.use = () => true;
  hub.request = async (_attempt, _channel, request) => {
    const path = new URL(request.url).pathname;
    if (path.includes("/instructions/entries")) {
      if (request.method === "GET")
        return Response.json({
          data: [...nativeInstructions].map(([key, value]) => ({ key, value })),
        });
      const key = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
      if (request.method === "PUT") {
        const body = (await request.json()) as { value: unknown };
        nativeInstructions.set(key, body.value);
      } else if (request.method === "DELETE") nativeInstructions.delete(key);
      return new Response(null, { status: 204 });
    }
    if (
      ["/api/experimental/mcp/kabiro_browser", "/api/experimental/mcp/kabiro_sources"].includes(
        path,
      ) &&
      request.method === "PUT"
    ) {
      nativeMCPServers.add(path.slice(path.lastIndexOf("/") + 1));
      return new Response(null, { status: 204 });
    }
    // OpenCode's native discovery protocol, not Kabiro's retired UI API.
    if (path === "/api/mcp")
      return Response.json({
        data: [...nativeMCPServers].map((name) => ({
          name,
          status: { status: "connected" },
        })),
      });
    if (path === "/api/event")
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            activityStreams.add(controller);
            publishActivity();
            request.signal.addEventListener(
              "abort",
              () => {
                activityStreams.delete(controller);
                controller.close();
              },
              { once: true },
            );
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    if (path === "/api/info") return Response.json({ version: upstream.openCode.version });
    if (path === "/api/location")
      return Response.json({
        directory: "/workspace/project",
        project: {
          id: "owned-controlled-project",
          directory: "/workspace/project",
          canonical: "/workspace/project",
        },
      });
    if (path === "/api/skill")
      return Response.json({
        data: installedSkills.map((id) => ({
          id,
          name: id,
          path: `/opt/kabiro/admitted-skills/${id}/SKILL.md`,
          content: "",
        })),
      });
    if (path === "/api/shell") return Response.json({ data: [] });
    if (path.endsWith("/log"))
      return new Response(
        `data: ${JSON.stringify({ type: "log.synced", aggregateID: path.split("/").at(-2), seq: 1 })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    if (path === "/api/session") {
      if (request.method === "POST") {
        const body = await request.json();
        nativeSessions.add(body.id);
        if (body.permissions) nativePermissions.set(body.id, structuredClone(body.permissions));
        return Response.json({ data: body });
      }
      return Response.json({ data: [], cursor: {} });
    }
    if (path.endsWith("/interrupt")) {
      interruptRequests += 1;
      return Response.json({ interrupted: true });
    }
    if (path.endsWith("/agent")) return new Response(null, { status: 204 });
    if (path.endsWith("/prompt")) {
      acceptedPrompts += 1;
      const body = (await request.json()) as {
        id: string;
        text: string;
        skills?: { id: string }[];
        metadata?: Record<string, unknown>;
      };
      payloads.push(body);
      requested.resolve();
      await release.promise;
      if (loseResponse) throw new Error("Injected response loss after acceptance");
      return Response.json({
        data: {
          id: body.id,
          sessionID: path.split("/").at(-2),
          type: "user",
          time: { created: 1 },
          delivery: "queue",
          payload: {
            text: body.text,
            ...(body.skills ? { skills: body.skills } : {}),
            ...(body.metadata ? { metadata: body.metadata } : {}),
          },
        },
      });
    }
    if (request.method === "DELETE" && path.includes("/inbox/")) {
      cancelledInputs.add(
        decodeURIComponent(fixtureValue(path.split("/").at(-1), 'path.split("/").at(-1)')),
      );
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/inbox")) {
      const body = (payloads.length > payloadStart ? payloads.at(-1) : undefined) as
        | { id: string; text: string; skills?: { id: string }[] }
        | undefined;
      return Response.json({
        data:
          !finished && body && !cancelledInputs.has(body.id)
            ? [
                {
                  id: body.id,
                  sessionID: path.split("/").at(-2),
                  type: "user",
                  time: { created: 1 },
                  delivery: "queue",
                  payload: { text: body.text, ...(body.skills ? { skills: body.skills } : {}) },
                },
              ]
            : [],
      });
    }
    if (path === "/api/model")
      return Response.json({
        data: [
          {
            providerID: "kabiro",
            id: buildModelID,
          },
        ],
      });
    const nativeID = path.match(/^\/api\/session\/([^/]+)$/)?.[1];
    if (nativeID && nativeSessions.has(nativeID)) {
      if (request.method === "PATCH") {
        const body = await request.json();
        if (body.permissions) nativePermissions.set(nativeID, structuredClone(body.permissions));
        return new Response(null, { status: 204 });
      }
      return Response.json({
        data: {
          id: nativeID,
          ...(nativePermissions.has(nativeID)
            ? { permissions: structuredClone(nativePermissions.get(nativeID)) }
            : {}),
          location: { directory: "/workspace/project" },
          model: {
            providerID: "kabiro",
            id: buildModelID,
          },
        },
      });
    }
    if (path.endsWith("/active")) {
      statusReads += 1;
      return Response.json({ data: {} });
    }
    if (path.endsWith("/message") && finished) {
      const prompt = payloads.at(-1) as { id: string; text: string } | undefined;
      return Response.json({
        data: [
          {
            id: `${prompt?.id}_assistant`,
            type: "assistant",
            time: { created: 2, completed: 3 },
            finish: "stop",
            content: [
              ...installedSkills.map((id) => ({
                type: "tool",
                id: `load_${id}`,
                name: "skill",
                state: {
                  status: "completed",
                  input: { id },
                  content: [{ type: "text", text: "Exact skill loaded" }],
                },
                time: { created: 2, completed: 3 },
              })),
              { type: "text", text: completionText },
            ],
          },
          { id: prompt?.id, type: "user", time: { created: 1 }, text: prompt?.text },
        ],
      });
    }
    if (path.endsWith("/message"))
      return Response.json({
        data: [
          {
            id: `msg_owned_boundary_${suffix}`,
            type: "agent-selected",
            agent: "build",
            time: { created: 0 },
          },
        ],
      });
    return Response.json({ data: [] });
  };
  hub.parentOperation = async (_attempt, operation, beforeSend) => {
    let sent = !beforeSend;
    await beforeSend?.(() => {
      sent = true;
    });
    if (!sent) throw new Error("Owned parent frame was not admitted");
    const { operationId: operationID, action } = operation;
    if (!operationID || !action) throw new Error("Owned commit operation identity required");
    if (action === "skills-install") {
      const manifest = JSON.parse(String(operation["data"])) as { files: { path: string }[] };
      installedSkills = [...new Set(manifest.files.map((file) => file.path.split("/")[0] ?? ""))];
      return { commitSHA: "", remoteSHA: "" };
    }
    if (action === "workspace-git") {
      const payload = JSON.parse(String(operation["data"] ?? "{}")) as { branch?: string };
      return {
        data: JSON.stringify({
          head: "d".repeat(40),
          branch: payload.branch ?? "main",
          files: [],
        }),
      };
    }
    const records = await database.client<Array<{ state: string; operationState: string }>>`
      SELECT turn.state, operation.state AS "operationState" FROM kabiro.agent_turn turn
        JOIN kabiro.change_commit_operation operation ON operation.id = turn.id
        WHERE turn.id = ${operationID}`;
    expect(records[0]?.state).toBe("completed");
    commitCalls.push(action);
    return { commitSHA: "d".repeat(40), remoteSHA: "d".repeat(40) };
  };
  const controllers = new Set<ReturnType<typeof createAgentController>>();
  // This controller fixture substitutes its external Source peer just as it
  // substitutes OpenCode. It is not a native Source fencing qualification.
  const fenceSource = async () => {};
  async function shutdown() {
    release.resolve();
    const joined = await Promise.allSettled(
      [...controllers].map((controller) => controller.shutdown()),
    );
    const failed = joined.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
  const controller = (startPersisted: () => Promise<null> = async () => null) => {
    const writers = createChangeWriterController({
      database,
      agentUsername: "owned-control",
      runtime: { stop: async () => {}, get: async () => ({ state: "stopped" }) },
      stopAgent: async () => {},
      protect: async () => {},
      fenceSource,
    });
    const active = createAgentController(database, hub, { startPersisted }, undefined, writers);
    controllers.add(active);
    return active;
  };
  return {
    database,
    connect(max: number) {
      if (!host) throw new Error("This fixture does not own a database connection kabiro");
      return host.connect(max);
    },
    userID,
    projectID,
    ticketID,
    revisionID,
    changeID,
    attemptID,
    workspaceID,
    sessionID,
    controller,
    payloads,
    completionText,
    hub,
    publishActivity,
    restoreEnvironment,
    shutdown,
    // Reset only the controlled peer's transient input state between complete
    // scenarios. Product turns, Sessions, runtime identities and usage remain.
    async nextInput() {
      const active =
        await database.client`SELECT id FROM kabiro.agent_turn WHERE change_id=${changeID}
        AND state IN ('pending','dispatching','running','uncertain') LIMIT 1`;
      if (active.length) throw Error("Controlled peer cannot reset an unsettled input");
      requested = Promise.withResolvers<void>();
      release = Promise.withResolvers<void>();
      payloadStart = payloads.length;
      finished = false;
      loseResponse = true;
    },
    writers: createChangeWriterController({
      database,
      agentUsername: "owned-control",
      runtime: { stop: async () => {}, get: async () => ({ state: "stopped" }) },
      stopAgent: async () => {},
      protect: async () => {},
      fenceSource,
    }),
    acceptResponse: () => {
      loseResponse = false;
    },
    statusReads: () => statusReads,
    finish: (text?: string) => {
      finished = true;
      loseResponse = false;
      if (text !== undefined) completionText = text;
      publishActivity();
    },
    commitCalls,
    get requested() {
      return requested.promise;
    },
    release: () => release.resolve(),
    requests: () => acceptedPrompts,
    interrupts: () => interruptRequests,
    async turn(commandID: string) {
      const rows = await database.client<
        Array<{ id: string; state: string; input: unknown; summary: string | null }>
      >`
        SELECT id, state, input, outcome_summary AS summary FROM kabiro.agent_turn WHERE command_id = ${commandID}`;
      return rows[0];
    },
    async dispose() {
      release.resolve();
      try {
        let stopFailure: unknown;
        try {
          await controller().stop(changeID);
        } catch (cause) {
          stopFailure = cause;
        }
        // Do not remove records while an unjoined observer may still use them.
        await shutdown();
        await database.client.begin(async (sql) => {
          // The live reconciler may still be preparing grants for this owned user.
          await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`forge-account:${userID}`},0))`;
          const safe = await sql<
            Array<{ id: string }>
          >`SELECT project.id FROM kabiro.project project
            WHERE project.id = ${projectID} AND project.created_by = ${userID} AND project.slug = ${`build-turn-${suffix}`}
              AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt attempt
                WHERE attempt.project_id=project.id
                  AND ((attempt.meta->>'createAttemptedAt') IS NOT NULL OR attempt.actor_uid IS NOT NULL))
              AND NOT EXISTS(SELECT 1 FROM kabiro.development_workspace workspace
                JOIN kabiro.substrate_provision provision ON provision.owner_id=workspace.id AND provision.kind='workspace'
                WHERE workspace.project_id=project.id AND (provision.resources#>>'{atespace,attemptedAt}' IS NOT NULL
                  OR provision.resources#>>'{policy,attemptedAt}' IS NOT NULL
                  OR provision.resources#>>'{template,attemptedAt}' IS NOT NULL)) FOR UPDATE`;
          if (!safe[0]) throw new Error("Owned non-created Build fixture cleanup refused");
          await sql`DELETE FROM kabiro.usage_operation WHERE project_id=${projectID} AND user_id=${userID}`;
          await sql`SET LOCAL session_replication_role = replica`;
          await sql`DELETE FROM kabiro.audit_event
            WHERE kind='usage.policy_command' AND scope_type='execution_policy'
              AND scope_id=${`checks-resume:${changeID}`} AND actor_id=${userID}`;
          await sql`DELETE FROM kabiro.project_environment WHERE project_id=${projectID}`;
          await sql`DELETE FROM kabiro.audit_event
            WHERE kind='access.change_editing_decision' AND scope_type='change' AND scope_id=${changeID}`;
          await sql`UPDATE kabiro.ticket_conversation SET active_coding_context_id=NULL WHERE project_id=${projectID}`;
          await sql`DELETE FROM kabiro.conversation_context WHERE conversation_id IN
            (SELECT id FROM kabiro.ticket_conversation WHERE project_id=${projectID})`;
          await sql`DELETE FROM kabiro.audit_event
            WHERE (kind='monitoring.evidence' AND scope_type='incident' AND scope_id IN
              (SELECT id::text FROM kabiro.monitoring_incident WHERE project_id=${projectID}))
               OR (kind='monitoring.command' AND scope_type='project' AND scope_id=${projectID})`;
          await sql`DELETE FROM kabiro.monitoring_incident WHERE project_id=${projectID}`;
          await sql`DELETE FROM kabiro.monitoring_hook WHERE project_id=${projectID}`;
          await sql`DELETE FROM kabiro.audit_event
            WHERE kind='review.feedback_command' AND payload->>'changeId'=${changeID}`;
          await sql`DELETE FROM kabiro.review_message
            WHERE feedback_id IN (SELECT id FROM kabiro.review_feedback WHERE change_id=${changeID})`;
          await sql`DELETE FROM kabiro.review_feedback WHERE change_id=${changeID}`;
          await sql`DELETE FROM kabiro.review_media WHERE change_id=${changeID}`;
          await sql`DELETE FROM kabiro.staging_promotion WHERE change_id=${changeID}`;
          await sql`DELETE FROM kabiro.operation
            WHERE kind IN ('delivery.merge','delivery.pull_request','delivery.branch_create')
              AND scope_type='change' AND scope_id=${changeID}`;
          await sql`DELETE FROM kabiro.delivery_approval WHERE change_id=${changeID}`;
          await sql`UPDATE kabiro.change SET session_active_turn_id = NULL WHERE id = ${changeID}`;
          await sql`DELETE FROM kabiro.candidate_review WHERE change_id=${changeID}`;
          await sql`DELETE FROM kabiro.substrate_provision WHERE kind='verification' AND owner_id IN
            (SELECT id FROM kabiro.verification WHERE change_id=${changeID})`;
          await sql`DELETE FROM kabiro.verification WHERE change_id=${changeID}`;
          await sql`DELETE FROM kabiro.audit_event
            WHERE kind='mcp.observation' AND payload->>'turnId' IN
              (SELECT id::text FROM kabiro.agent_turn WHERE project_id=${projectID})`;
          await sql`DELETE FROM kabiro.operation
            WHERE kind = 'coding.session_archive'
              AND scope_type='agent_turn' AND scope_id IN
                (SELECT id::text FROM kabiro.agent_turn WHERE project_id=${projectID})`;
          await sql`DELETE FROM kabiro.attachment_reference WHERE attachment_id IN
            (SELECT id FROM kabiro.attachment WHERE project_id=${projectID})`;
          await sql`DELETE FROM kabiro.attachment WHERE project_id=${projectID}`;
          await sql`DELETE FROM kabiro.audit_event
            WHERE (kind='mcp.access_decision' AND (payload->>'projectId'=${projectID} OR scope_id IN
              (SELECT id::text FROM kabiro.library_item WHERE kind='mcp' AND scope='project' AND project_id=${projectID})))
               OR (kind='mcp.policy_approval' AND scope_id IN
              (SELECT id::text FROM kabiro.library_item WHERE kind='mcp' AND scope='project' AND project_id=${projectID}))`;
          await sql`DELETE FROM kabiro.operation
            WHERE kind IN ('mcp.secret_write','mcp.token_refresh','mcp.connect','mcp.oauth_flow')
              AND scope_type='connection' AND scope_id IN
                (SELECT id::text FROM kabiro.library_item WHERE kind='mcp' AND scope='project' AND project_id=${projectID})`;
          await sql`DELETE FROM kabiro.library_choice WHERE context_id=${projectID} OR created_by=${userID}`;
          await sql`DELETE FROM kabiro.library_revision WHERE kind='mcp' AND library_id IN
            (SELECT id FROM kabiro.library_item WHERE kind='mcp' AND scope='project' AND project_id=${projectID})`;
          await sql`DELETE FROM kabiro.library_item WHERE kind='mcp' AND scope='project' AND project_id=${projectID}`;
          await sql`UPDATE kabiro.library_item SET project_grants = project_grants - ${projectID}::text WHERE kind='mcp' AND project_grants ? ${projectID}::text`;
          await sql`SET LOCAL session_replication_role = origin`;
          await sql`DELETE FROM kabiro.agent_turn WHERE project_id = ${projectID}`;
          await sql`SET LOCAL session_replication_role = replica`;
          await sql`DELETE FROM kabiro.change_commit_operation WHERE change_id = ${changeID}`;
          // Recovery may create another immutable attempt in this exact owned
          // Project. The guard above rejects every actually created runtime.
          await sql`DELETE FROM kabiro.operation
            WHERE scope_type='runtime_attempt' AND scope_id IN
              (SELECT id::text FROM kabiro.runtime_attempt WHERE project_id=${projectID})`;
          await sql`DELETE FROM kabiro.runtime_attempt WHERE project_id = ${projectID}`;
          await sql`DELETE FROM kabiro.operation
            WHERE kind='workspace.terminal_op' AND scope_type='operation' AND scope_id IN
              (SELECT id::text FROM kabiro.operation WHERE kind='workspace.command' AND scope_id=${workspaceID})`;
          await sql`DELETE FROM kabiro.operation
            WHERE created_by=${userID}
               OR (kind='environments.write' AND payload->>'projectID'=${projectID})
               OR (kind='forge.grant' AND (payload->>'projectId'=${projectID} OR payload->>'userId'=${userID}))
               OR (kind='forge.branch' AND payload->>'projectId'=${projectID})
               OR (kind='forge.account' AND scope_type='user' AND scope_id=${userID})
               OR (scope_type='project' AND scope_id=${projectID})
               OR (scope_type='workspace' AND scope_id=${workspaceID})`;
          await sql`DELETE FROM kabiro.audit_event
            WHERE actor_id=${userID}
               OR (scope_type IN ('project','learning') AND scope_id=${projectID})
               OR (scope_type='workspace' AND scope_id=${workspaceID})`;
          await sql`DELETE FROM kabiro.substrate_provision WHERE kind='workspace' AND owner_id=${workspaceID}`;
          await sql`DELETE FROM kabiro.development_workspace WHERE id = ${workspaceID} AND project_id = ${projectID}`;
          await sql`DELETE FROM kabiro.change WHERE id = ${changeID} AND project_id = ${projectID}`;
          await sql`UPDATE kabiro.ticket
            SET requirement_approval_id = NULL,
                approved_requirement_revision_id = NULL,
                approved_technical_design_revision_id = NULL,
                requirement_approved_by = NULL,
                requirement_approved_at = NULL,
                approved_monitoring_incident_id = NULL,
                approved_monitoring_policy_id = NULL
            WHERE id = ${ticketID} AND requirement_approval_id = ${approvalID} AND requirement_approved_by = ${userID}`;
          await sql`DELETE FROM kabiro.requirement_revision WHERE ticket_id = ${ticketID} AND created_by = ${userID}`;
          await sql`DELETE FROM kabiro.conversation_entry WHERE conversation_id IN
            (SELECT id FROM kabiro.ticket_conversation WHERE project_id=${projectID})`;
          await sql`DELETE FROM kabiro.ticket_conversation WHERE project_id = ${projectID}`;
          await sql`SET LOCAL session_replication_role = origin`;
          await sql`DELETE FROM kabiro.ticket WHERE id = ${ticketID} AND project_id = ${projectID}`;
          await sql`DELETE FROM kabiro.project WHERE id = ${projectID} AND created_by = ${userID}`;
          // Published installation guidance retains its author until the owned database
          // is disposed. Do not rewrite provenance or delete shared guidance to remove a user.
          await sql`DELETE FROM auth."user" WHERE id = ${userID} AND email = ${`build-turn-${suffix}@kabiro.local`}
            AND NOT EXISTS(SELECT 1 FROM kabiro.library_revision WHERE kind='skill' AND (created_by=${userID} OR published_updated_by=${userID}))`;
        });
        if (stopFailure) throw stopFailure;
      } finally {
        try {
          await database.client.end();
          await host?.dispose();
        } finally {
          restoreEnvironment();
        }
      }
    },
  };
}

/** Observe only this controlled operation; normal SQL still reaches the owned database. */
export function guardWriterCoordination(create: () => Sql) {
  const held = new Map<string, symbol>();
  let acquisitions = 0;
  return {
    get acquisitions() {
      return acquisitions;
    },
    get heldKeys() {
      return [...held.keys()];
    },
    coordination() {
      const connection = create();
      const owner = Symbol("owned coordination connection");
      return new Proxy(connection, {
        apply(target, thisArg, args) {
          const [parts, key] = args;
          const statement = Array.isArray(parts) ? parts.join("?").trim() : "";
          const lock = statement === "SELECT pg_advisory_lock(hashtextextended(?, 0))";
          const unlock = statement === "SELECT pg_advisory_unlock(hashtextextended(?, 0))";
          if ((!lock && !unlock) || typeof key !== "string")
            return Reflect.apply(target, thisArg, args);
          if (lock && held.has(key)) throw new Error("Reentrant writer coordination lock");
          return Promise.resolve(Reflect.apply(target, thisArg, args)).then((result) => {
            if (lock) {
              held.set(key, owner);
              acquisitions++;
            } else if (held.get(key) === owner) {
              held.delete(key);
            }
            return result;
          });
        },
        get(target, property, receiver) {
          if (property !== "end") return Reflect.get(target, property, receiver);
          return async (options?: { timeout?: number }) => {
            try {
              await target.end(options);
            } finally {
              for (const [key, holder] of held) if (holder === owner) held.delete(key);
            }
          };
        },
      });
    },
  };
}
