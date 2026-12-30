import { expect } from "bun:test";
import type { createDatabase, DbExecutor } from "#db/client";
import { libraryChoice, libraryItem } from "#db/schema";
import { canonicalRequirementContent } from "#domain/requirement";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import { changeOutcomeScope } from "../../apps/kabiro/src/agents/agent/turn-observation";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { starterSkills } from "../../apps/kabiro/src/agents/skills/starters";
import { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import upstream from "../../upstream.json";
import { applyEnv, openOwnedDatabase, seedTicketWorkspace, uid } from "./integration-helpers";
import { fixtureValue } from "./value";

const buildModelID = process.env["KABIRO_AGENT_MODEL_ID"] ?? "kabiro-coding-model";

export async function disableStarterSkillsIn(
  db: DbExecutor,
  userID: string,
  projectID: string,
  database: ReturnType<typeof createDatabase>,
) {
  const choices = (
    await createSkillController(database).viewIn(db, userID, projectID)
  ).choices.filter((i) => i.scope === "system" && i.state === "enable");
  if (!choices.length) return;
  const ids = new Set(choices.map((c) => c.libraryId));
  const items = starterSkills
    .filter((s) => ids.has(s.id))
    .map((s) => ({
      id: s.id,
      kind: "skill" as const,
      scope: "system" as const,
      latestRevision: 1,
      currentContent: s.content,
    }));
  if (items.length) await db.insert(libraryItem).values(items).onConflictDoNothing();
  await db
    .insert(libraryChoice)
    .values(
      choices.map((c) => ({
        id: crypto.randomUUID(),
        itemId: c.libraryId,
        scope: "project" as const,
        projectId: projectID,
        userId: null,
        role: c.role,
        state: "disable" as const,
        createdBy: userID,
      })),
    )
    .onConflictDoNothing();
}

type PromptBody = {
  id: string;
  text: string;
  skills?: { id: string }[];
  metadata?: Record<string, unknown>;
};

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
  const restoreEnvironment = applyEnv({
    KABIRO_FORGEJO_API_URL: "https://owned-build.kabiro.invalid/api/v1/",
    KABIRO_FORGEJO_PUBLIC_URL: "https://owned-build.kabiro.invalid",
  });
  const seeded = await seedTicketWorkspace(database, {
    canonical,
    baseSHA,
    withAdmin: Boolean(ownedDb),
  }).catch(async (cause: unknown) => {
    try {
      await ownedDb?.dispose();
    } finally {
      restoreEnvironment();
    }
    throw cause;
  });
  const { userID, projectID, changeID, sessionID } = seeded;
  const suffix = projectID.replaceAll("-", "").slice(0, 12);
  if (ownedDb)
    await database.db.transaction((tx) => disableStarterSkillsIn(tx, userID, projectID, database));

  let [requested, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let [payloadStart, acceptedPrompts, interruptRequests] = [0, 0, 0];
  let [loseResponse, finished] = [true, false];
  let nativeFailure: string | undefined;
  let messageFailures = 0;
  let completionText = `\`\`\`kabiro-build-result\n${JSON.stringify({
    status: "ready",
    summary: "Owned fixture implementation and checks completed.",
    criteria: (JSON.parse(canonical) as { acceptanceCriteria: string[] }).acceptanceCriteria.map(
      (_, i) => ({ criterion: i + 1, evidence: "Controlled fixture acceptance." }),
    ),
    checks: [{ command: "owned-fixture-check", passed: true }],
    remaining: [],
  })}\n\`\`\``;
  const [commitCalls, payloads, cancelledInputs] = [
    [] as string[],
    [] as PromptBody[],
    new Set<string>(),
  ];
  let installedSkills: string[] = [];
  let workspaceHead = baseSHA;
  const [nativeInstructions, nativeSessions] = [new Map<string, unknown>(), new Set([sessionID])];
  const hub = new RuntimeHub(async () => {});
  const json = (data: unknown) => Response.json({ data });
  const noContent = () => new Response(null, { status: 204 });
  const sse = (event: unknown) =>
    new Response(`data: ${JSON.stringify(event)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  const inboxEntry = (body: PromptBody, path: string) => ({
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

  const staticRoutes: Record<string, () => Response> = {
    "/api/info": () => Response.json({ version: upstream.openCode.version }),
    "/api/model": () => json([{ providerID: "kabiro", id: buildModelID }]),
    "/api/location": () =>
      Response.json({
        directory: "/workspace/project",
        project: {
          id: "owned-controlled-project",
          directory: "/workspace/project",
          canonical: "/workspace/project",
        },
      }),
    "/api/skill": () =>
      json(
        installedSkills.map((id) => ({
          id,
          name: id,
          path: `/opt/kabiro/admitted-skills/${id}/SKILL.md`,
          content: "",
        })),
      ),
    "/api/event": () => sse({ id: `evt_${uid()}`, type: "server.connected", data: {} }),
  };

  hub.connected = () => true;
  hub.use = () => true;
  hub.request = async (_attempt, _channel, request) => {
    const path = new URL(request.url).pathname;
    if (staticRoutes[path]) return staticRoutes[path]();
    if (path.includes("/instructions/entries")) {
      if (request.method === "GET")
        return json([...nativeInstructions].map(([key, value]) => ({ key, value })));
      const key = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
      if (request.method === "PUT")
        nativeInstructions.set(key, ((await request.json()) as { value: unknown }).value);
      else if (request.method === "DELETE") nativeInstructions.delete(key);
      return noContent();
    }
    if (
      (request.method === "PUT" && path.startsWith("/api/experimental/mcp/")) ||
      path.endsWith("/agent") ||
      path.endsWith("/model")
    )
      return noContent();
    if (path.endsWith("/log"))
      return sse({ type: "log.synced", aggregateID: path.split("/").at(-2), seq: 1 });
    if (path === "/api/session") {
      if (request.method !== "POST") return Response.json({ data: [], cursor: {} });
      const body = await request.json();
      nativeSessions.add(body.id);
      return json(body);
    }
    if (path.endsWith("/interrupt")) {
      interruptRequests++;
      return Response.json({ interrupted: true });
    }
    if (path.endsWith("/prompt")) {
      acceptedPrompts++;
      const body = (await request.json()) as PromptBody;
      payloads.push(body);
      requested.resolve();
      await release.promise;
      if (loseResponse) throw new Error("Injected response loss after acceptance");
      return json(inboxEntry(body, path));
    }
    if (request.method === "DELETE" && path.includes("/inbox/")) {
      cancelledInputs.add(
        decodeURIComponent(fixtureValue(path.split("/").at(-1), "inbox entry id")),
      );
      return noContent();
    }
    if (path.endsWith("/inbox")) {
      const body = payloads.length > payloadStart ? payloads.at(-1) : undefined;
      return json(
        !finished && body && !cancelledInputs.has(body.id) ? [inboxEntry(body, path)] : [],
      );
    }
    const nativeID = path.match(/^\/api\/session\/([^/]+)$/)?.[1];
    if (nativeID && nativeSessions.has(nativeID))
      return request.method === "PATCH"
        ? noContent()
        : json({
            id: nativeID,
            location: { directory: "/workspace/project" },
            model: { providerID: "kabiro", id: buildModelID },
          });
    if (path.endsWith("/active")) return json({});
    if (path.endsWith("/message")) {
      if (messageFailures) {
        messageFailures--;
        return new Response("Native history is temporarily unavailable", { status: 503 });
      }
      if (!finished)
        return json([
          {
            id: `msg_owned_boundary_${suffix}`,
            type: "agent-selected",
            agent: "build",
            time: { created: 0 },
          },
        ]);
      const prompt = payloads.at(-1);
      return json([
        {
          id: `${prompt?.id}_idle`,
          type: "idle",
          outcome: nativeFailure ? "failed" : "succeeded",
          time: { created: 4 },
          ...(nativeFailure ? { error: { message: nativeFailure } } : {}),
        },
        ...(!nativeFailure
          ? [
              {
                id: `${prompt?.id}_assistant`,
                type: "assistant",
                time: { created: 2, completed: 3 },
                finish: "stop",
                content: [{ type: "text", text: completionText }],
              },
            ]
          : []),
        {
          id: prompt?.id,
          type: "user",
          time: { created: 1 },
          text: prompt?.text,
          metadata: prompt?.metadata,
        },
      ]);
    }
    return json([]);
  };
  hub.parentOperation = async (_attempt, operation) => {
    const { operationId: operationID, action } = operation;
    if (!operationID || !action) throw new Error("Owned commit operation identity required");
    if (action === "skills-install") {
      const manifest = JSON.parse(String(operation["data"])) as { files: { path: string }[] };
      installedSkills = [...new Set(manifest.files.map((f) => f.path.split("/")[0] ?? ""))];
      return { commitSHA: "", remoteSHA: "" };
    }
    if (action === "workspace-git") {
      const req = JSON.parse(String(operation["data"] ?? "{}")) as { branch?: string };
      return {
        data: JSON.stringify({ head: workspaceHead, branch: req.branch ?? "main", files: [] }),
      };
    }
    expect(activeRuns.get(operationID)).toBeDefined();
    commitCalls.push(action);
    workspaceHead = "d".repeat(40);
    return { commitSHA: workspaceHead, remoteSHA: workspaceHead };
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
    const active = createAgentController(database, hub, {
      startPersisted,
      get: async (id) =>
        hub.connected(id)
          ? ({
              id,
              workspaceId: id,
              projectId: seeded.projectID,
              changeId: seeded.changeID,
              workspaceKind: "ticket",
              runtimeKind: "ticket",
              revision: baseSHA,
              state: "ready",
              connected: true,
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
            } as const)
          : null,
    });
    controllers.add(active);
    return active;
  };
  return {
    ...seeded,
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
    failNative(message: string) {
      nativeFailure = message;
      finished = true;
      loseResponse = false;
    },
    failMessageRead() {
      messageFailures++;
    },
    commitCalls,
    get requested() {
      return requested.promise;
    },
    release: () => release.resolve(),
    requests: () => acceptedPrompts,
    interrupts: () => interruptRequests,
    async turn(commandID: string) {
      const live = activeRuns.byCommand(commandID);
      if (live)
        return {
          id: live.id,
          state: live.sessionId && live.promptId ? "running" : "dispatching",
          summary: null as string | null,
        };
      const last = activeRuns.lastOutcome(changeOutcomeScope(changeID));
      return last?.commandId === commandID
        ? { id: last.id, state: last.state, summary: last.summary ?? null }
        : undefined;
    },
    async dispose() {
      release.resolve();
      try {
        await controller()
          .stop(changeID)
          .catch(() => {});
        await shutdown();
      } finally {
        activeRuns.clearProject(projectID);
        try {
          await ownedDb?.dispose();
        } finally {
          restoreEnvironment();
        }
      }
    },
  };
}
