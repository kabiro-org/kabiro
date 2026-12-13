import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalRequirementContent } from "#domain/requirement";
import type { SystemContract } from "#domain/system-contract";
import { createProjectAppPreviews } from "../../apps/kabiro/src/platform/access/runtime";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import upstream from "../../upstream.json";
import { buildModelID } from "../fixtures/change-agent-turns";
import { controlledForgeProtection } from "../fixtures/forge";
import {
  seedProjectGraph,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import {
  nativeBuildProcessFixture,
  nativeProcessProtocol,
} from "../fixtures/native-process-protocol";
import { callKabiroFunction } from "../fixtures/server-functions";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

async function withForgePreviewEnv<T>(
  handler: (request: Request) => Response | Promise<Response>,
  token: string,
  fn: (
    database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>,
    forgeOrigin: string,
  ) => Promise<T>,
): Promise<T> {
  return withOwnedResource(kabiroProcess, async (kabiro) => {
    const database = kabiro.connect();
    try {
      return await withMockHttpServer(handler, async ({ url }) => {
        const previous = {
          KABIRO_FORGEJO_API_URL: process.env["KABIRO_FORGEJO_API_URL"],
          KABIRO_FORGEJO_PUBLIC_URL: process.env["KABIRO_FORGEJO_PUBLIC_URL"],
          KABIRO_FORGEJO_TOKEN: process.env["KABIRO_FORGEJO_TOKEN"],
          KABIRO_FORGEJO_OWNER: process.env["KABIRO_FORGEJO_OWNER"],
        };
        process.env["KABIRO_FORGEJO_API_URL"] = `${url}/api/v1/`;
        process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://owned-app-preview.invalid";
        process.env["KABIRO_FORGEJO_TOKEN"] = token;
        process.env["KABIRO_FORGEJO_OWNER"] = "owned";
        try {
          return await fn(database, url);
        } finally {
          for (const [name, value] of Object.entries(previous))
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
      });
    } finally {
      await database.client.end({ timeout: 2 });
    }
  });
}

test.each(["ready", "paused", "unavailable"] as const)(
  "Development App names come from their admitted revision without compute: %s",
  async (state) => {
    const revision = "a".repeat(40);
    const calls: string[] = [];
    let sourceUnavailable = state === "unavailable";
    await withForgePreviewEnv(
      (request) => {
        expect(request.method).toBe("GET");
        const url = new URL(request.url);
        calls.push(url.pathname + url.search);
        expect(url.pathname).toBe("/api/v1/repos/owned/app/contents/.kabiro/system.json");
        expect(url.searchParams.get("ref")).toBe(revision);
        if (sourceUnavailable) return new Response(null, { status: 503 });
        return Response.json({
          encoding: "base64",
          sha: "b".repeat(40),
          content: Buffer.from(
            JSON.stringify({
              version: 1,
              primaryApp: "website",
              apps: [
                {
                  id: "website",
                  label: "Declared website",
                  command: ["node", "web.mjs"],
                  port: 4321,
                  healthPath: "/",
                },
                {
                  id: "editor",
                  label: "Declared visual editor",
                  command: ["node", "editor.mjs"],
                  port: 3002,
                  healthPath: "/",
                },
              ],
            }),
          ).toString("base64"),
        });
      },
      "owned-preview-label-fixture",
      async (database, forgeOrigin) => {
        const stranger = crypto.randomUUID();
        const workspace = crypto.randomUUID();
        const { userId: owner, projectId: project } = await seedProjectGraph(database.client, {
          userName: "Mara",
          projectName: "Owned App labels",
          repositoryUrl: `${forgeOrigin}/owned/app.git`,
          membership: { role: "developer", manageProject: false },
        });
        await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${stranger},'Mara',${`${stranger}@kabiro.local`})`;
        await database.client`INSERT INTO kabiro.development_workspace(
          id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
          VALUES(${workspace},${project},'personal',${owner},'main',${revision},${owner})`;

        async function declaredAttempt(workspaceID: string, createdBy: string, paused = false) {
          const id = await recordUncreatedWorkspaceAttempt(database, {
            workspaceID,
            createdBy,
            generation: 1,
            parentHash: "c".repeat(64),
            childHash: "d".repeat(64),
            connectorURL: "wss://owned-app-preview.invalid/internal/runtime-connect",
          });
          await database.client`UPDATE kabiro.runtime_attempt
            SET state=${paused ? "paused" : "ready"},declared_apps='["app","app-editor"]'::jsonb WHERE id=${id}`;
          return id;
        }

        const attempt = await declaredAttempt(workspace, owner, state === "paused");
        const attempts: string[] = [attempt];
        const previews = createProjectAppPreviews(database, () => {
          throw new Error("Declared App names must not start or require a Connector");
        });
        await expect(previews(project, stranger)).rejects.toThrow("Project not found");
        expect(calls).toEqual([]);
        await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
          VALUES(${project},${stranger},'developer',${owner})`;
        await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${stranger}`;
        expect(await previews(project, stranger)).toEqual([]);
        expect(calls).toEqual([]);

        if (state === "unavailable") {
          const requirementContent = canonicalRequirementContent({
            summary: "Batch preview label discovery",
            acceptanceCriteria: ["Failed revision lookups are coalesced across batches"],
            nonGoals: [],
          });
          const requirementDigest = createHash("sha256").update(requirementContent).digest("hex");
          for (let index = 0; index < 5; index++) {
            const ticketID = crypto.randomUUID();
            const requirementRevisionID = crypto.randomUUID();
            const changeID = crypto.randomUUID();
            const ticketWorkspace = crypto.randomUUID();
            const branch = `kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`;
            await database.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${ticketID},${project},'Mara',${owner})`;
            await database.client`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
              VALUES(${requirementRevisionID},${ticketID},'requirement',1,${requirementContent},${requirementDigest},${owner})`;
            await database.client`UPDATE kabiro.ticket SET approved_requirement_revision_id=${requirementRevisionID},
              requirement_approved_by=${owner},requirement_approved_at=now() WHERE id=${ticketID}`;
            await database.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
              VALUES(${changeID},${project},${ticketID},${requirementRevisionID},${branch},${revision},'active',${owner})`;
            await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,ticket_id,change_id,source_branch,source_revision,created_by)
              VALUES(${ticketWorkspace},${project},'ticket',${ticketID},${changeID},${branch},${revision},${owner})`;
            const ticketAttempt = await declaredAttempt(ticketWorkspace, owner);
            await database.client`UPDATE kabiro.change SET runtime_attempt_id=${ticketAttempt} WHERE id=${changeID}`;
            attempts.push(ticketAttempt);
          }
        }

        const first = await previews(project, owner);
        expect(first.map((app) => [app.channel, app.label])).toEqual(
          state === "unavailable"
            ? attempts.flatMap(() => [
                ["app", "App · Mara"],
                ["app-editor", "editor · Mara"],
              ])
            : [
                ["app", "Declared website · Mara"],
                ["app-editor", "Declared visual editor · Mara"],
              ],
        );
        expect(
          first.every((app) => attempts.includes(app.attemptID ?? "") && app.projectID === project),
        ).toBe(true);
        expect(calls).toHaveLength(1);
        if (state !== "unavailable") {
          expect(await previews(project, owner)).toEqual(first);
          expect(calls).toHaveLength(1);
          expect(await previews(project, stranger)).toEqual([]);
          expect(calls).toHaveLength(1);
        } else {
          sourceUnavailable = false;
          const recovered = await previews(project, owner);
          expect(recovered.map((app) => [app.channel, app.label])).toEqual(
            attempts.flatMap(() => [
              ["app", "Declared website · Mara"],
              ["app-editor", "Declared visual editor · Mara"],
            ]),
          );
          expect(calls).toHaveLength(2);
        }
        expect(
          await database.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${project}`,
        ).toHaveLength(0);
        const [retained] = await database.client<{ state: string; revision: string }[]>`
          SELECT state,revision FROM kabiro.runtime_attempt WHERE id=${attempt}`;
        expect(retained).toEqual({ state: state === "paused" ? "paused" : "ready", revision });
      },
    );
  },
  60_000,
);

test.each([
  "unconfigured",
  "configuring",
  "first-open",
  "not-started",
  "stopped",
  "failed",
  "starting",
  "ready",
  "paused",
] as const)(
  "declared Project Apps are discoverable without commissioning compute: %s",
  async (state) => {
    const revision = "a".repeat(40);
    const contract: SystemContract = {
      version: 1,
      primaryApp: "web",
      apps: ["web", "forms-web", "forms-api", "forms-admin"].map((id, index) => ({
        id,
        label: ["Website", "Forms editor", "Forms API", "Forms administration"][index] ?? id,
        command: ["node", "dev.mjs"],
        port: 4300 + index,
        healthPath: "/",
      })),
    };
    const calls: string[] = [];
    await withForgePreviewEnv(
      (request) => {
        expect(request.method).toBe("GET");
        expect(request.headers.get("authorization")).toBe("Bearer owned-preview-fixture");
        const url = new URL(request.url);
        calls.push(url.pathname + url.search);
        if (url.pathname === "/api/v1/repos/owned/acme/branches/main")
          return Response.json({ name: "main", commit: { id: revision } });
        if (url.pathname === "/api/v1/repos/owned/acme/contents/.kabiro/system.json") {
          if (state === "unconfigured" || state === "configuring")
            return Response.json({ message: "Configuration is not confirmed" }, { status: 404 });
          expect(url.searchParams.get("ref")).toBe(revision);
          return Response.json({
            encoding: "base64",
            sha: "b".repeat(40),
            content: Buffer.from(JSON.stringify(contract)).toString("base64"),
          });
        }
        return new Response("Unexpected fixture request", { status: 404 });
      },
      "owned-preview-fixture",
      async (database) => {
        let attempt: string | null = null;
        let native: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
        try {
          const { userId: owner, projectId: project } = await seedProjectGraph(database.client, {
            userName: "Owned preview reader",
            projectName: "Owned ACME Preview",
            repositoryUrl: "https://owned-app-preview.invalid/owned/acme.git",
            membership: { role: "developer", manageProject: false },
          });
          const [contributor, stranger] = [crypto.randomUUID(), crypto.randomUUID()];
          for (const id of [contributor, stranger])
            await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Owned preview reader',${`${id}@kabiro.local`})`;
          await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
            VALUES(${project},${contributor},'product-contributor',${owner})`;

          if (state !== "unconfigured") {
            const now = new Date().toISOString();
            await database.client`UPDATE kabiro.project
              SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', ${JSON.stringify({
                id: crypto.randomUUID(),
                state: state === "configuring" ? "pending" : "ready",
                payload: { task: "configuration", commandId: crypto.randomUUID() },
                result: null,
                error: null,
                createdBy: owner,
                createdAt: now,
                updatedAt: now,
                completedAt: state === "configuring" ? null : now,
              })}::jsonb) WHERE id=${project}`;
          }
          const hasAttempt = !["unconfigured", "configuring", "first-open", "not-started"].includes(
            state,
          );
          if (state !== "first-open")
            await database.client`UPDATE kabiro.project
              SET staging_preview=${JSON.stringify({ state: "pending", revision, runtimeAttemptId: null })}::jsonb WHERE id=${project}`;
          if (hasAttempt) {
            native = await nativeJobsFixture(database, project, contract);
            attempt = await native.startStaging(owner);
            await database.client`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${attempt}`;
          }

          const nativeCalls = native?.calls.length ?? 0;
          const previews = createProjectAppPreviews(database, () => {
            throw new Error("Declared Apps must not require live Connector channels");
          });
          await expect(previews(project, stranger)).rejects.toThrow("Project not found");
          expect(calls).toEqual([]);
          const first = await previews(project, contributor);
          if (state === "unconfigured" || state === "configuring") {
            expect(first).toEqual([]);
            expect(calls).toEqual([]);
            expect(
              await database.client`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${project}`,
            ).toHaveLength(0);
            return;
          }
          expect(first.map((app) => [app.channel, app.label])).toEqual([
            ["app", "Staging · Website"],
            ["app-forms-web", "Staging · Forms editor"],
            ["app-forms-api", "Staging · Forms API"],
            ["app-forms-admin", "Staging · Forms administration"],
          ]);
          for (const app of first) {
            expect(app.projectID).toBe(project);
            if (["starting", "ready", "paused"].includes(state)) {
              if (!attempt)
                throw Error("The controlled native Staging owner did not bind its Attempt");
              expect(app.attemptID).toBe(attempt);
            } else expect(app.attemptID).toBeUndefined();
          }
          expect(await previews(project, contributor)).toEqual(first);
          expect(calls.filter((path) => path.includes("/contents/"))).toHaveLength(1);
          expect(
            await database.client`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${project}`,
          ).toHaveLength(hasAttempt ? 1 : 0);
          expect(
            await database.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${project}`,
          ).toHaveLength(0);
          expect(
            await database.client`SELECT id FROM kabiro.project WHERE id=${project} AND staging_preview IS NOT NULL`,
          ).toHaveLength(state === "first-open" ? 0 : 1);
          if (hasAttempt) {
            const [retained] = await database.client<{ state: string }[]>`
              SELECT state FROM kabiro.runtime_attempt WHERE id=${attempt}`;
            expect(retained?.state).toBe(state);
          }
          expect(native?.calls.length ?? 0).toBe(nativeCalls);
        } finally {
          await native?.close();
        }
      },
    );
  },
  60_000,
);

test.each(["Build", "Staging"] as const)(
  "%s reconnects both Connector roles without replacing compute or replaying work",
  async (target) => {
    await withOwnedResource(controlledForgeProtection, async (forge) => {
      await withOwnedResource(
        () =>
          kabiroProcess(undefined, {
            KABIRO_FORGEJO_ADMIN_TOKEN: forge.KABIRO_FORGEJO_ADMIN_TOKEN,
            KABIRO_FORGEJO_API_URL: forge.KABIRO_FORGEJO_API_URL,
            KABIRO_FORGEJO_PUBLIC_URL: "https://owned-build.kabiro.invalid",
          }),
        async (proc) => {
          const database = proc.connect();
          const sockets: WebSocket[] = [];
          let native: Awaited<ReturnType<typeof nativeProcessProtocol>> | undefined;
          let ownedFixture: Awaited<ReturnType<typeof nativeBuildProcessFixture>> | undefined;
          let slowIdentityReads = false;
          let delayedIdentityReads = 0;
          try {
            native = await nativeProcessProtocol(proc, database, async (method) => {
              if (slowIdentityReads && method === "GetActor") {
                delayedIdentityReads++;
                await Bun.sleep(1_200);
              }
            });
            const peer = native;
            await proc.kill(await proc.start());
            const owned = await nativeBuildProcessFixture(database, peer);
            ownedFixture = owned;
            if (target === "Staging") {
              await database.client`UPDATE kabiro.project
                SET staging_preview=${JSON.stringify({ state: "pending", revision: "a".repeat(40), runtimeAttemptId: null })}::jsonb
                WHERE id=${owned.projectID}`;
              await peer.startStaging(owned.projectID, owned.userID, {
                version: 1,
                primaryApp: "web",
                apps: [
                  {
                    id: "web",
                    label: "Owned Web",
                    command: ["node", "web.js"],
                    port: 4321,
                    healthPath: "/",
                  },
                ],
              });
            }
            const [attempt] = await database.client<{ id: string }[]>`
              SELECT id FROM kabiro.runtime_attempt WHERE project_id = ${owned.projectID}
                AND (${target} = 'Build' AND id = ${owned.attemptID} OR ${target} = 'Staging' AND isolated_kind = 'staging')`;
            if (!attempt) throw new Error("Owned reconnect attempt missing");
            const attemptID = attempt.id;
            await proc.start();
            const headers = {
              cookie: await proc.signIn(),
              origin: proc.base,
              "content-type": "application/json",
            };
            let promptID: string | undefined;
            let queuedInput: unknown;
            let promptCalls = 0;
            let mutationCalls = 0;
            let activeReads = 0;
            let installedSkills: string[] = [];
            let permissions: unknown[] | undefined;
            const instructions = new Map<string, unknown>();
            const mcpServers = new Set<string>();

            const send = (socket: WebSocket, payload: unknown) =>
              socket.send(JSON.stringify(payload));
            const connect = (role: "parent" | "child") =>
              peer.connect(attemptID, role, (socket) => {
                sockets.push(socket);
                socket.addEventListener("message", async (event) => {
                  const frame = JSON.parse(String(event.data)) as {
                    type: string;
                    path: string;
                    method: string;
                    data: string;
                    streamId: string;
                    operationId: string;
                    action: string;
                    channel: string;
                  };
                  if (frame.channel === "source")
                    return void (await peer.sourceFence(socket, frame));
                  if (frame.type === "operation-request") {
                    if (!["browser-renew", "browser-close"].includes(frame.action)) {
                      mutationCalls += 1;
                      if (frame.action !== "skills-install")
                        throw new Error(`Unexpected owned Connector operation: ${frame.action}`);
                      const manifest = JSON.parse(frame.data) as { files: { path: string }[] };
                      installedSkills = [
                        ...new Set(
                          manifest.files.map((file) =>
                            fixtureValue(file.path.split("/")[0], 'file.path.split("/")[0]'),
                          ),
                        ),
                      ];
                    }
                    send(socket, {
                      type: "operation-response",
                      operationId: frame.operationId,
                      action: frame.action,
                    });
                    return;
                  }
                  if (frame.type !== "http-request") return;
                  const path = new URL(frame.path, "http://owned.invalid").pathname;
                  if (path.endsWith("/log")) {
                    send(socket, {
                      type: "http-response",
                      streamId: frame.streamId,
                      status: 200,
                      headers: { "content-type": "text/event-stream" },
                    });
                    send(socket, {
                      type: "stream-data",
                      streamId: frame.streamId,
                      data: Buffer.from(
                        `data: ${JSON.stringify({ type: "log.synced", aggregateID: owned.sessionID, seq: 1 })}\n\n`,
                      ).toString("base64"),
                    });
                    send(socket, { type: "stream-end", streamId: frame.streamId });
                    return;
                  }
                  if (frame.method !== "GET" && frame.method !== "HEAD") mutationCalls += 1;
                  const bodyJson = () => JSON.parse(Buffer.from(frame.data, "base64").toString());
                  let data: unknown = [];
                  let status = 200;
                  if (path.includes("/instructions/entries")) {
                    if (frame.method === "GET")
                      data = [...instructions].map(([key, value]) => ({ key, value }));
                    else {
                      status = 204;
                      const key = decodeURIComponent(
                        fixtureValue(path.split("/").at(-1), 'path.split("/").at(-1)'),
                      );
                      if (frame.method === "PUT")
                        instructions.set(key, (bodyJson() as { value: unknown }).value);
                      else instructions.delete(key);
                    }
                  } else if (
                    [
                      "/api/experimental/mcp/kabiro_browser",
                      "/api/experimental/mcp/kabiro_sources",
                    ].includes(path) &&
                    frame.method === "PUT"
                  ) {
                    mcpServers.add(fixtureValue(path.split("/").at(-1), 'path.split("/").at(-1)'));
                    status = 204;
                  } else if (path === "/api/mcp")
                    data = [...mcpServers].map((name) => ({
                      name,
                      status: { status: "connected" },
                    }));
                  else if (path === "/api/info") data = { version: upstream.openCode.version };
                  else if (path === "/api/location")
                    data = {
                      directory: "/workspace/project",
                      project: {
                        id: "owned-controlled-project",
                        directory: "/workspace/project",
                        canonical: "/workspace/project",
                      },
                    };
                  else if (path === "/api/skill")
                    data = installedSkills.map((id) => ({
                      id,
                      name: id,
                      path: `/opt/kabiro/admitted-skills/${id}/SKILL.md`,
                      content: "",
                    }));
                  else if (path.endsWith("/agent")) status = 204;
                  else if (path === "/api/model")
                    data = [{ providerID: "kabiro", id: buildModelID }];
                  else if (path === `/api/session/${owned.sessionID}`) {
                    if (frame.method === "PATCH") {
                      const body = bodyJson() as { permissions?: unknown[] };
                      if (body.permissions) permissions = structuredClone(body.permissions);
                      status = 204;
                    } else
                      data = {
                        id: owned.sessionID,
                        ...(permissions ? { permissions: structuredClone(permissions) } : {}),
                        location: { directory: "/workspace/project" },
                        model: { providerID: "kabiro", id: buildModelID },
                      };
                  } else if (path.endsWith("/active")) {
                    activeReads += 1;
                    data = promptID ? { [owned.sessionID]: { type: "running" } } : {};
                  } else if (path.endsWith("/prompt")) {
                    promptCalls += 1;
                    const payload = bodyJson() as { id: string };
                    promptID = payload.id;
                    data = {
                      id: promptID,
                      sessionID: owned.sessionID,
                      type: "user",
                      time: { created: 1 },
                      delivery: "queue",
                      payload,
                    };
                    queuedInput = data;
                  } else if (path.endsWith("/inbox")) data = queuedInput ? [queuedInput] : [];
                  else if (path.endsWith("/message"))
                    data = promptID
                      ? [
                          {
                            id: promptID,
                            type: "user",
                            time: { created: 1 },
                            text: "Owned reconnect",
                          },
                        ]
                      : [
                          {
                            id: "msg_owned_boundary",
                            type: "agent-selected",
                            agent: "build",
                            time: { created: 0 },
                          },
                        ];
                  send(socket, {
                    type: "http-response",
                    streamId: frame.streamId,
                    status,
                    headers: { "content-type": "application/json" },
                  });
                  if (status !== 204)
                    send(socket, {
                      type: "stream-data",
                      streamId: frame.streamId,
                      data: Buffer.from(
                        JSON.stringify(path === "/api/location" ? data : { data, cursor: {} }),
                      ).toString("base64"),
                    });
                  send(socket, { type: "stream-end", streamId: frame.streamId });
                });
              });

            const state = async () => {
              const [row] = await database.client<
                { state: string; failure: string | null; updatedAt: string }[]
              >`SELECT state, failure, updated_at::text AS "updatedAt" FROM kabiro.runtime_attempt WHERE id = ${attempt.id}`;
              return row;
            };
            const identity = async () => [
              ...(await database.client`
              SELECT attempt.id,attempt.generation,attempt.revision,attempt.workspace_id,
                attempt.atespace,attempt.meta->>'actorName' AS actor,attempt.actor_uid,attempt.meta->'bindingIntent' AS intent,
                attempt.meta->>'parentConnectorTokenHash' AS parent_hash,
                attempt.provision_resources#>>'{atespace,value,metadata,uid}' AS atespace_uid,
                attempt.provision_resources#>>'{template,value,metadata,uid}' AS template_uid
              FROM kabiro.runtime_attempt attempt
              WHERE attempt.project_id=${owned.projectID} AND attempt.atespace IS NOT NULL ORDER BY attempt.id`),
            ];

            const before = await identity();
            expect(
              before.every(
                (row) =>
                  row["actor_uid"] &&
                  row["atespace_uid"] &&
                  row["template_uid"] &&
                  row["parent_hash"],
              ),
            ).toBe(true);
            const lifecycleBefore = peer.calls.filter((call) => !call.method.startsWith("Get"));
            const beforeConnection = await state();
            slowIdentityReads = target === "Staging";
            let parent = await connect("parent");
            let child = await connect("child");
            await eventually(
              state,
              (row) => row?.state === "ready" && row.updatedAt !== beforeConnection?.updatedAt,
              "Current Connector readiness was not observed",
            );
            const parentHeaders = await peer.connectorHeaders(attemptID, "parent");
            for (const invalid of [
              { "x-kabiro-runtime-actor-uid": crypto.randomUUID() },
              { "x-kabiro-runtime-actor-uid": "" },
              { "x-kabiro-runtime-generation": "2" },
              { "x-kabiro-connector-role": "child" },
            ]) {
              expect(
                (
                  await fetch(`${proc.base}/internal/runtime-connect`, {
                    headers: { ...parentHeaders, ...invalid },
                  })
                ).status,
              ).toBe(401);
            }

            const commandID = crypto.randomUUID();
            if (target === "Build") {
              const response = await callKabiroFunction(
                proc.base,
                "sendCodingPrompt",
                [owned.changeID, { commandId: commandID, text: "Owned reconnect" }],
                headers,
              );
              expect(response).toMatchObject({ ok: true });
              if (!response.ok) throw new Error(response.message);
              expect(response.value.turn?.commandId).toBe(commandID);
              expect(await owned.turn(commandID)).toMatchObject({ id: response.value.turn?.id });
              await eventually(
                async () => {
                  const turn = await owned.turn(commandID);
                  if (turn && ["failed", "uncertain", "needs-resolution"].includes(turn.state))
                    throw new Error(
                      `Owned reconnect admission ${turn.state}: ${turn.summary ?? "No summary"}`,
                    );
                  return turn;
                },
                (turn) => turn?.state === "running",
                "Build dispatch missing",
                30_000,
              );
              expect(promptCalls).toBe(1);
              expect(permissions).toContainEqual({
                action: "question",
                resource: "*",
                effect: "deny",
              });
            }

            const turn = target === "Build" ? await owned.turn(commandID) : undefined;
            const beforeMutations = mutationCalls;
            const beforeReads = activeReads;
            const beforeFences = [...peer.sourceFences];
            parent.close();
            child.close();
            await eventually(
              state,
              (row) =>
                row?.state === "starting" &&
                Boolean(row.failure?.endsWith("connector reconnecting")),
              "Reconnect grace missing",
            );
            if (target === "Build") {
              expect(
                await serverCall(
                  callKabiroFunction(proc.base, "getAgentView", [owned.changeID], headers),
                ),
              ).toMatchObject({
                state: "working",
                sessionAvailable: true,
                runtimeConnected: false,
                turn: { id: turn?.id, state: "running" },
              });
            }
            parent = await connect("parent");
            child = await connect("child");
            await eventually(
              state,
              (row) => row?.state === "ready" && row.failure === null,
              "Same attempt did not reconnect",
            );
            expect(await identity()).toEqual(before);
            if (target === "Build") {
              await eventually(
                async () => activeReads,
                (reads) => reads > beforeReads,
                "Same Build observer did not resume after reconnect",
              );
              expect(
                await serverCall(
                  callKabiroFunction(proc.base, "getAgentView", [owned.changeID], headers),
                ),
              ).toMatchObject({
                state: "working",
                runtimeConnected: true,
                turn: { id: turn?.id, state: "running" },
              });
              expect(await owned.turn(commandID)).toEqual(turn);
            } else {
              const [preview] = await database.client<
                { id: string }[]
              >`SELECT (staging_preview->>'runtimeAttemptId')::uuid AS id FROM kabiro.project WHERE id = ${owned.projectID}`;
              expect(preview?.id).toBe(attempt.id);
            }
            expect(promptCalls).toBe(target === "Build" ? 1 : 0);
            expect(mutationCalls).toBe(beforeMutations);
            expect(peer.sourceFences).toEqual(beforeFences);
            expect(peer.calls.filter((call) => !call.method.startsWith("Get"))).toEqual(
              lifecycleBefore,
            );
            if (target === "Staging") expect(delayedIdentityReads).toBeGreaterThan(0);
          } finally {
            await proc.shutdown();
            for (const socket of sockets) socket.close();
            await ownedFixture?.shutdown();
            ownedFixture?.restoreEnvironment();
            await native?.close();
            await database.client.end({ timeout: 0 });
          }
        },
      );
    });
  },
  120_000,
);
