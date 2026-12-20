import { expect } from "bun:test";
import type { createDatabase, DbExecutor } from "#db/client";
import { libraryChoice } from "#db/schema";
import { ticketWorkspaceIdentity } from "#domain/digests";
import { canonicalRequirementContent } from "#domain/requirement";
import { runtimeIdentity } from "#domain/runtime";
import { NIL_UUID } from "#domain/skills-and-mcp";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import upstream from "../../upstream.json";
import {
  applyEnv,
  approveTicketRequirement,
  openOwnedDatabase,
  seedProjectGraph,
  seedUser,
  uid,
} from "./integration-helpers";
import { recordRuntimeEnvironmentIntent } from "./substrate";
import { fixtureValue } from "./value";

export const buildModelID = process.env["KABIRO_AGENT_MODEL_ID"] ?? "kabiro-coding-model";

export async function disableStarterSkillsIn(
  db: DbExecutor,
  userID: string,
  projectID: string,
  database: ReturnType<typeof createDatabase>,
) {
  const rows = (await createSkillController(database).getLibraryIn(db, userID, projectID)).choices
    .filter((i) => i.scope === "system" && i.state === "enable")
    .map((c) => ({
      itemKind: "skill" as const,
      itemId: c.libraryId,
      scope: "project" as const,
      contextId: projectID,
      userId: NIL_UUID,
      role: c.role,
      state: "disable" as const,
      revisionId: null,
      version: 1,
      createdBy: userID,
    }));
  if (rows.length) await db.insert(libraryChoice).values(rows).onConflictDoNothing();
}

export async function fixture(
  canonical = canonicalRequirementContent({
    summary: "Owned Build regression",
    acceptanceCriteria: ["A bounded local check passes"],
    nonGoals: [],
  }),
  baseSHA = "a".repeat(40),
  externalDatabase?: ReturnType<typeof createDatabase>,
) {
  const ownedDb = externalDatabase ? undefined : await openOwnedDatabase();
  const database = externalDatabase ?? fixtureValue(ownedDb, "ownedDb").database;
  const [userID, projectID, ticketID, revisionID, changeID] = [uid(), uid(), uid(), uid(), uid()];
  const workspaceID = ticketWorkspaceIdentity(changeID).workspaceID;
  const attemptID = runtimeIdentity(workspaceID, 1).attemptID;
  const suffix = projectID.replaceAll("-", "").slice(0, 12);
  const sessionID = `ses_owned_${suffix}`;
  const restoreEnvironment = applyEnv({
    KABIRO_FORGEJO_API_URL: "https://owned-build.kabiro.invalid/api/v1/",
    KABIRO_FORGEJO_PUBLIC_URL: "https://owned-build.kabiro.invalid",
  });
  await database.client
    .begin(async (sql) => {
      if (ownedDb)
        await seedUser(sql, {
          name: "Owned fixture administrator",
          email: `fixture-admin-${uid()}@kabiro.local`,
          admin: true,
        });
      await seedProjectGraph(sql, {
        userId: userID,
        userName: "Owned Build Admission",
        email: `build-turn-${suffix}@kabiro.local`,
        projectId: projectID,
        projectSlug: `build-turn-${suffix}`,
        projectName: "Owned Build Admission",
        repositoryUrl: "https://owned-build.kabiro.invalid/owned/owned-build.git",
        membership: { role: "developer", manageProject: false },
        ticket: { id: ticketID, title: "Owned Build regression" },
      });
      await approveTicketRequirement(sql, ticketID, userID, canonical, 1, revisionID);
      const branch = `kabiro/change-${suffix}`;
      await sql`INSERT INTO kabiro.change(id, project_id, ticket_id, approved_requirement_revision_id, branch_name, base_sha, state, created_by) VALUES (${changeID}, ${projectID}, ${ticketID}, ${revisionID}, ${branch}, ${baseSHA}, 'active', ${userID})`;
      await sql`INSERT INTO kabiro.development_workspace(id, project_id, kind, ticket_id, change_id, source_branch, source_revision, created_by) VALUES (${workspaceID}, ${projectID}, 'ticket', ${ticketID}, ${changeID}, ${branch}, ${baseSHA}, ${userID})`;
      await sql`INSERT INTO kabiro.runtime_attempt(id, project_id, change_id, workspace_id, generation, revision, state, created_by, atespace, actor_name, spec)
        VALUES (${attemptID}, ${projectID}, ${changeID}, ${workspaceID}, 1, ${baseSHA}, 'starting', ${userID}, ${`proj-${projectID.replaceAll("-", "")}`}, ${`runtime-${attemptID.replaceAll("-", "")}`}, '{"connectorURL":"wss://owned-build.kabiro.invalid/internal/runtime-connect","egressHosts":[],"workerSelector":{}}'::jsonb)`;
      await recordRuntimeEnvironmentIntent(sql, attemptID);
      await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${attemptID}`;
      await sql`UPDATE kabiro.change SET runtime_attempt_id=${attemptID}, opencode_session_id=${sessionID}, session_state='committed', session_updated_at=now() WHERE id=${changeID}`;
    })
    .catch(async (cause: unknown) => {
      try {
        await (ownedDb ? ownedDb.dispose() : database.client.end());
      } finally {
        restoreEnvironment();
      }
      throw cause;
    });
  if (ownedDb)
    await database.db.transaction((tx) => disableStarterSkillsIn(tx, userID, projectID, database));

  let [requested, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let [payloadStart, acceptedPrompts, interruptRequests] = [0, 0, 0];
  let [loseResponse, finished] = [true, false];
  let completionText = `\`\`\`kabiro-build-result\n${JSON.stringify({
    status: "ready",
    summary: "Owned fixture implementation and checks completed.",
    criteria: (JSON.parse(canonical) as { acceptanceCriteria: string[] }).acceptanceCriteria.map(
      (_, i) => ({ criterion: i + 1, evidence: "Controlled fixture acceptance." }),
    ),
    checks: [{ command: "owned-fixture-check", passed: true }],
    remaining: [],
  })}\n\`\`\``;
  const [commitCalls, payloads] = [[] as string[], [] as unknown[]];
  const cancelledInputs = new Set<string>();
  let installedSkills: string[] = [];
  const nativeInstructions = new Map<string, unknown>();
  const nativeSessions = new Set([sessionID]);
  const hub = new RuntimeHub(async () => {});
  const noContent = () => new Response(null, { status: 204 });
  const inboxEntry = (
    body: {
      id: string;
      text: string;
      skills?: { id: string }[];
      metadata?: Record<string, unknown>;
    },
    path: string,
  ) => ({
    id: body.id,
    sessionID: path.split("/").at(-2),
    type: "user",
    time: { created: 1 },
    delivery: "queue",
    payload: {
      text: body.text,
      ...(body.skills && { skills: body.skills }),
      ...(body.metadata && { metadata: body.metadata }),
    },
  });

  hub.connected = () => true;
  hub.use = () => true;
  hub.request = async (_attempt, _channel, request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/info") return Response.json({ version: upstream.openCode.version });
    if (path === "/api/model")
      return Response.json({ data: [{ providerID: "kabiro", id: buildModelID }] });
    if (path === "/api/location")
      return Response.json({
        directory: "/workspace/project",
        project: {
          id: "owned-controlled-project",
          directory: "/workspace/project",
          canonical: "/workspace/project",
        },
      });
    if (path === "/api/mcp") return Response.json({ data: [] });
    if (path === "/api/skill")
      return Response.json({
        data: installedSkills.map((id) => ({
          id,
          name: id,
          path: `/opt/kabiro/admitted-skills/${id}/SKILL.md`,
          content: "",
        })),
      });
    if (path.includes("/instructions/entries")) {
      if (request.method === "GET")
        return Response.json({
          data: [...nativeInstructions].map(([key, value]) => ({ key, value })),
        });
      const key = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
      if (request.method === "PUT")
        nativeInstructions.set(key, ((await request.json()) as { value: unknown }).value);
      else if (request.method === "DELETE") nativeInstructions.delete(key);
      return noContent();
    }
    if (request.method === "PUT" && path.startsWith("/api/experimental/mcp/")) return noContent();
    if (path === "/api/event")
      return new Response(
        `data: ${JSON.stringify({ id: `evt_${uid()}`, type: "server.connected", data: {} })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    if (path.endsWith("/log"))
      return new Response(
        `data: ${JSON.stringify({ type: "log.synced", aggregateID: path.split("/").at(-2), seq: 1 })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    if (path === "/api/session") {
      if (request.method !== "POST") return Response.json({ data: [], cursor: {} });
      const body = await request.json();
      nativeSessions.add(body.id);
      return Response.json({ data: body });
    }
    if (path.endsWith("/interrupt")) {
      interruptRequests++;
      return Response.json({ interrupted: true });
    }
    if (path.endsWith("/agent")) return noContent();
    if (path.endsWith("/prompt")) {
      acceptedPrompts++;
      const body = (await request.json()) as Parameters<typeof inboxEntry>[0];
      payloads.push(body);
      requested.resolve();
      await release.promise;
      if (loseResponse) throw new Error("Injected response loss after acceptance");
      return Response.json({ data: inboxEntry(body, path) });
    }
    if (request.method === "DELETE" && path.includes("/inbox/")) {
      cancelledInputs.add(
        decodeURIComponent(fixtureValue(path.split("/").at(-1), "inbox entry id")),
      );
      return noContent();
    }
    if (path.endsWith("/inbox")) {
      const body = (payloads.length > payloadStart ? payloads.at(-1) : undefined) as
        | Parameters<typeof inboxEntry>[0]
        | undefined;
      return Response.json({
        data: !finished && body && !cancelledInputs.has(body.id) ? [inboxEntry(body, path)] : [],
      });
    }
    const nativeID = path.match(/^\/api\/session\/([^/]+)$/)?.[1];
    if (nativeID && nativeSessions.has(nativeID)) {
      if (request.method === "PATCH") return noContent();
      return Response.json({
        data: {
          id: nativeID,
          location: { directory: "/workspace/project" },
          model: { providerID: "kabiro", id: buildModelID },
        },
      });
    }
    if (path.endsWith("/active")) return Response.json({ data: {} });
    if (path.endsWith("/message")) {
      if (!finished)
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
      const prompt = payloads.at(-1) as { id: string; text: string } | undefined;
      return Response.json({
        data: [
          {
            id: `${prompt?.id}_assistant`,
            type: "assistant",
            time: { created: 2, completed: 3 },
            finish: "stop",
            content: [{ type: "text", text: completionText }],
          },
          { id: prompt?.id, type: "user", time: { created: 1 }, text: prompt?.text },
        ],
      });
    }
    return Response.json({ data: [] });
  };
  hub.parentOperation = async (_attempt, operation) => {
    const { operationId: operationID, action } = operation;
    if (!operationID || !action) throw new Error("Owned commit operation identity required");
    if (action === "skills-install") {
      const manifest = JSON.parse(String(operation["data"])) as { files: { path: string }[] };
      installedSkills = [...new Set(manifest.files.map((f) => f.path.split("/")[0] ?? ""))];
      return { commitSHA: "", remoteSHA: "" };
    }
    if (action === "workspace-git")
      return { data: JSON.stringify({ head: "d".repeat(40), branch: "main", files: [] }) };
    const [row] = await database.client<
      Array<{ state: string }>
    >`SELECT state FROM kabiro.agent_turn WHERE id = ${operationID}`;
    expect(row?.state).toBe("completed");
    commitCalls.push(action);
    return { commitSHA: "d".repeat(40), remoteSHA: "d".repeat(40) };
  };
  const controllers = new Set<ReturnType<typeof createAgentController>>();
  const shutdown = async () => {
    release.resolve();
    const failed = (await Promise.allSettled([...controllers].map((c) => c.shutdown()))).find(
      (r) => r.status === "rejected",
    );
    if (failed?.status === "rejected") throw failed.reason;
  };
  const controller = (startPersisted: () => Promise<null> = async () => null) => {
    const active = createAgentController(database, hub, { startPersisted });
    controllers.add(active);
    return active;
  };
  return {
    database,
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
    hub,
    restoreEnvironment,
    shutdown,
    async nextInput() {
      [requested, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      payloadStart = payloads.length;
      finished = false;
      loseResponse = true;
    },
    acceptResponse() {
      loseResponse = false;
    },
    finish(text?: string) {
      finished = true;
      loseResponse = false;
      if (text !== undefined) completionText = text;
    },
    commitCalls,
    get requested() {
      return requested.promise;
    },
    release: () => release.resolve(),
    requests: () => acceptedPrompts,
    interrupts: () => interruptRequests,
    async turn(commandID: string) {
      return (
        await database.client<
          Array<{ id: string; state: string; input: unknown; summary: string | null }>
        >`SELECT id, state, input, outcome_summary AS summary FROM kabiro.agent_turn WHERE command_id = ${commandID}`
      )[0];
    },
    async dispose() {
      release.resolve();
      try {
        await controller()
          .stop(changeID)
          .catch(() => {});
        await shutdown();
      } finally {
        try {
          await (ownedDb ? ownedDb.dispose() : database.client.end());
        } finally {
          restoreEnvironment();
        }
      }
    },
  };
}
