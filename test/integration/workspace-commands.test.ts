import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { emergencyAdministratorID } from "#auth/policy";
import { workspace, workspaceCodingSession } from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import { runtimeConnectorToken } from "#domain/runtime";
import { workspaceSSHUsername } from "#domain/workspace";
import { createModelsController } from "../../apps/kabiro/src/agents/models/api";
import { RuntimeHub, RuntimeParentOperationError } from "../../apps/kabiro/src/coding/runtime/hub";
import { createDeveloperIDERuntime } from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
import { createPersonalCoding } from "../../apps/kabiro/src/coding/workspace/personal-coding";
import {
  createPersonalGit,
  personalGitRepository,
} from "../../apps/kabiro/src/coding/workspace/personal-git";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { createWorkspaceSSHGateway } from "../../apps/kabiro/src/coding/workspace/ssh-gateway";
import { createWorkspaceSubmission } from "../../apps/kabiro/src/coding/workspace/submission";
import { createRuntimeAccess } from "../../apps/kabiro/src/platform/access/runtime";
import { createUserSSHKeys } from "../../apps/kabiro/src/platform/access/ssh-keys";
import {
  seedDeveloper,
  seedMember,
  seedTicketWorkspace,
  seedUser,
  sha,
  uid,
  withEnv,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { createMockSubstrateStore, substrateFixture } from "../fixtures/substrate";

const noCompute = async (): Promise<never> => {
  throw new Error("Unexpected compute");
};

test.each(["read", "recover"] as const)(
  "Personal Coding %s: constant sidebar reads and explicit native recovery",
  (mode) =>
    withTestDb(async (database) => {
      const owned = await seedTicketWorkspace(database);
      const workspaceID = uid();
      await database.db.insert(workspace).values({
        id: workspaceID,
        projectId: owned.projectID,
        kind: "personal",
        ownerUserId: owned.userID,
        branch: "main",
        revision: sha("a"),
        atespace: "personal-view",
        actorName: "personal-view",
        createdBy: owned.userID,
      });
      const first = {
        id: uid(),
        workspaceId: workspaceID,
        opencodeSessionId: "ses_first",
        admission: {
          id: uid(),
          commandId: uid(),
          kind: "build" as const,
          userId: owned.userID,
          modelId: "model",
          skillRevisionIds: [],
        },
      };
      const second = {
        ...first,
        id: uid(),
        opencodeSessionId: "ses_second",
        admission: { ...first.admission, id: uid() },
      };
      await database.db.insert(workspaceCodingSession).values([first, second]);
      const hub = new RuntimeHub(async () => {});
      hub.connected = () => true;
      const requests: string[] = [];
      const waiting = Promise.withResolvers<void>();
      hub.parentOperation = async () => ({
        data: JSON.stringify({ head: sha("a"), branch: "main", files: [] }),
      });
      hub.request = async (_workspace, _channel, request) => {
        const url = new URL(request.url);
        requests.push(url.pathname);
        const json = (data: unknown) => Response.json({ data, cursor: {} });
        if (url.pathname === "/api/event")
          return new Response(
            new ReadableStream({
              start(c) {
                request.signal.addEventListener("abort", () => c.close(), { once: true });
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        if (url.pathname.endsWith("/wait")) {
          waiting.resolve();
          await new Promise<void>((resolve) =>
            request.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/api/session/active")
          return json({ ses_second: { type: "running" } });
        if (url.pathname.endsWith("/message")) {
          const selected = url.pathname.includes("ses_first") ? first : second;
          return json([
            ...(selected === first
              ? [
                  { id: "idle_first", type: "idle", outcome: "succeeded", time: { created: 4 } },
                  {
                    id: "asst_first",
                    type: "assistant",
                    finish: "stop",
                    time: { created: 2, completed: 3 },
                    content: [],
                  },
                ]
              : []),
            {
              id: `msg_kabiro_${selected.admission.id.replaceAll("-", "")}`,
              type: "user",
              text: "Build",
              time: { created: 1 },
            },
          ]);
        }
        if (url.pathname === "/api/session/ses_first" || url.pathname === "/api/session/ses_second")
          return json({
            id: url.pathname.split("/").at(-1),
            location: { directory: "/workspace" },
          });
        if (url.pathname.endsWith("/prompt"))
          throw new Error("Observation must not start inference");
        return json([]);
      };
      const personal = createPersonalCoding(
        database,
        hub,
        createModelsController(database),
        createPersonalGit(database, hub),
      );
      try {
        const view = await personal.view(owned.userID, workspaceID, { sessionId: first.id });
        expect(view.state).toBe("idle");
        expect(view.sessions.find((s) => s.id === second.id)?.state).toBe("working");
        expect(requests.filter((p) => p === "/api/session/ses_second")).toHaveLength(0);
        expect(requests.filter((p) => p === "/api/event")).toHaveLength(0);
        expect(requests.filter((p) => p === "/api/session/active").length).toBeLessThanOrEqual(2);
        if (mode === "read") {
          hub.connected = () => false;
          await expect(
            personal.renameSession(owned.userID, workspaceID, {
              sessionId: first.id,
              title: "Offline rename",
            }),
          ).rejects.toThrow("Workspace must be awake to rename this session.");
          await expect(
            personal.deleteSession(owned.userID, workspaceID, { sessionId: first.id }),
          ).rejects.toThrow("Workspace must be awake to delete this session.");
          expect(
            await database.db
              .select({ id: workspaceCodingSession.id })
              .from(workspaceCodingSession)
              .where(eq(workspaceCodingSession.id, first.id)),
          ).toHaveLength(1);
        } else if (mode === "recover") {
          await personal.recover();
          await waiting.promise;
          await eventually(
            async () =>
              (
                await database.db
                  .select({ input: workspaceCodingSession.admission })
                  .from(workspaceCodingSession)
                  .where(eq(workspaceCodingSession.id, first.id))
              )[0]?.input,
            (input) => input === null,
            "Completed native admission was not cleared",
          );
          expect(requests.some((p) => p.endsWith("/prompt"))).toBe(false);
        }
      } finally {
        await personal.shutdown();
      }
    }),
  30_000,
);

test(
  "Workspace IDE runtime routes, multi-language LSP sockets, and SSH SSO identity policy",
  () =>
    withOwnedResource(substrateFixture, async (f) => {
      const sql = f.database.client;
      const actor = await f.createdActor();
      const store = createMockSubstrateStore(f.config.runtime, { onCreateActor: () => actor });
      const b = store.bucket(f.atespace);
      b.set("Atespace", structuredClone(f.space));
      b.set(`ActorTemplate:${f.template.metadata.name}`, structuredClone(f.template));
      b.set(`Actor:${actor.metadata.name}`, structuredClone(actor));
      const runtime = await f.controller(store.call);
      await sql`UPDATE kabiro.workspace SET actor_uid=${actor.metadata.uid}::uuid WHERE id=${f.attemptID}`;
      await runtime.start(f.projectID, f.userID);
      const fakeActor = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const u = new URL(req.url);
          if (u.pathname === "/events") {
            const enc = new TextEncoder();
            return new Response(
              new ReadableStream({
                start(c) {
                  const send = (m: unknown) =>
                    c.enqueue(enc.encode(`data: ${JSON.stringify(m)}\n\n`));
                  send({
                    type: "hello",
                    channels: [
                      { name: "source", kind: "source" },
                      { name: "ide", kind: "ide" },
                    ],
                  });
                  send({ type: "status", phase: "ready" });
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          return new Response("not found", { status: 404 });
        },
      });
      const tok = runtimeConnectorToken(f.secret, f.attemptID, 1);
      f.hub.allow(f.attemptID, actor.metadata.uid, {
        token: tok,
        listenURL: `http://127.0.0.1:${fakeActor.port}`,
      });
      f.hub.connect(f.attemptID);
      for (let i = 0; i < 20 && !f.hub.ready(f.attemptID); i++) await Bun.sleep(10);

      const sources = createWorkspaceSourceController(f.database, f.hub);
      try {
        const ideRuntime = createDeveloperIDERuntime(
          f.database,
          {
            ...runtime,
            processAction: noCompute,
            closeTerminal: noCompute,
          },
          f.hub,
        );
        const sessionID = uid();
        await sql`INSERT INTO auth.session(id,token,user_id,login_method,authenticated_at,expires_at) VALUES(${sessionID},${uid()},${f.userID},'password',now(),now()+interval '1 hour')`;

        const ctxRes = await ideRuntime.route(
          `/api/workspaces/${f.workspaceID}/runtime`,
          new Request(`https://kabiro.test/api/workspaces/${f.workspaceID}/runtime`),
          f.userID,
        );
        expect(ctxRes?.status).toBe(200);
        const ctxBody = (await ctxRes?.json()) as { state: string; workspaceID: string };
        expect([ctxBody.state, ctxBody.workspaceID]).toEqual(["ready", f.workspaceID]);

        const pySock = await ideRuntime.socketData(
          `/api/workspaces/${f.workspaceID}/runtime/language/python`,
          f.userID,
        );
        expect([pySock?.channel, pySock?.path, pySock?.accessToken, pySock?.owner]).toEqual([
          "language",
          `/python/${f.workspaceID}`,
          undefined,
          { userID: f.userID, projectID: f.projectID },
        ]);
        expect(
          await ideRuntime.socketData(
            `/api/workspaces/${f.workspaceID}/runtime/language/INVALID_LANG!`,
            f.userID,
          ),
        ).toBeUndefined();

        const eventsRes = await ideRuntime.route(
          `/api/workspaces/${f.workspaceID}/runtime/processes/events`,
          new Request(
            `https://kabiro.test/api/workspaces/${f.workspaceID}/runtime/processes/events`,
          ),
          f.userID,
        );
        expect(eventsRes?.status).toBe(200);
        const reader = eventsRes?.body?.getReader();
        expect((await reader?.read())?.done).toBe(false);
        f.hub.revokeSession({ projectID: f.projectID, userID: f.userID });
        expect((await reader?.read())?.done).toBe(true);

        await seedUser(sql, {
          id: emergencyAdministratorID,
          name: "Emergency",
          email: "em@kabiro.local",
          admin: true,
        });
        await seedMember(sql, f.projectID, emergencyAdministratorID, { updatedBy: f.userID });
        const emWorkspaceID = personalWorkspaceIdentity(
          f.projectID,
          emergencyAdministratorID,
        ).workspaceID;
        await sql`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,atespace,actor_name,actor_uid,created_by)
            VALUES(${emWorkspaceID},${f.projectID},'personal',${emergencyAdministratorID},'main',${sha("a")},${f.atespace},${`runtime-${emWorkspaceID.replaceAll("-", "")}`},${uid()},${emergencyAdministratorID})`;
        await sql`INSERT INTO kabiro.user_ssh_key(id,user_id,title,key_type,fingerprint) VALUES (${uid()},${f.userID},'reg','ssh-ed25519','SHA256:reg'),(${uid()},${emergencyAdministratorID},'em','ssh-ed25519','SHA256:em')`;
        const policy = { companySignIn: true };
        const sshGateway = createWorkspaceSSHGateway({
          database: f.database,
          sshKeys: createUserSSHKeys(f.database),
          runtimeHub: { ready: () => true, sourceConnected: () => true },
          runtimeController: {
            start: noCompute,
            startPersisted: noCompute,
            resumeForSource: noCompute,
            get: async () => null,
          },
          runtimeAccess: createRuntimeAccess(f.database, () => {}),
          kabiroOrigin: "https://kabiro.test",
          policy: () => policy,
        });
        try {
          const authSsh = (fingerprint: string, wsID = f.workspaceID, verifyOnly?: boolean) =>
            sshGateway.authorize(
              new Request("http://127.0.0.1/internal/ssh-gateway/authorize", {
                method: "POST",
                headers: { "x-kabiro-ssh-gateway-secret": sshGateway.secret },
                body: JSON.stringify({
                  username: workspaceSSHUsername(wsID),
                  fingerprint,
                  ...(verifyOnly ? { verifyOnly: true } : {}),
                }),
              }),
            );
          expect((await authSsh("SHA256:reg")).status).toBe(401);
          await sql`UPDATE auth.session SET login_method='sso', authenticated_at=now()-interval '23 hours' WHERE id=${sessionID}`;
          const probeRes = await authSsh("SHA256:reg", f.workspaceID, true);
          expect(probeRes.status).toBe(200);
          expect(await probeRes.json()).toEqual({ ok: true });
          const fullRes = await authSsh("SHA256:reg");
          expect(fullRes.status).toBe(200);
          const { streamToken } = (await fullRes.json()) as { streamToken: string };
          const grant = sshGateway.authorizeStream(
            new Request("http://127.0.0.1/internal/ssh-gateway/exec", {
              headers: {
                "x-kabiro-ssh-gateway-secret": sshGateway.secret,
                "x-kabiro-ssh-stream-token": streamToken,
              },
            }),
            "/exec",
          );
          expect(grant).not.toBeInstanceOf(Response);
          const ownerExpiry = (grant as { owner?: { expiresAtMs?: number } }).owner?.expiresAtMs;
          // SSO session authenticated 23h ago has ~1h left, well under the 8h default SSH grant TTL.
          expect(ownerExpiry).toBeDefined();
          expect((ownerExpiry ?? 0) - Date.now()).toBeLessThan(2 * 60 * 60 * 1_000);
          await sql`INSERT INTO auth.session(id,token,user_id,login_method,authenticated_at,expires_at) VALUES(${uid()},${uid()},${emergencyAdministratorID},'password',now(),now()+interval '1 hour')`;
          expect((await authSsh("SHA256:em", emWorkspaceID)).status).toBe(200);
        } finally {
          await sshGateway.close();
        }
      } finally {
        await fakeActor.stop(true);
        await sources.close();
      }
    }),
  60_000,
);

test(
  "shared workspace submission and personal Git enforce branch protection, idempotency, origin rules, and authority",
  () =>
    withEnv(
      {
        KABIRO_INTERNAL_URL: "http://kabiro-internal.release.svc:3000",
        KABIRO_FORGEJO_API_URL: "https://owned-build.kabiro.invalid/api/v1/",
        KABIRO_FORGEJO_PUBLIC_URL: "https://owned-build.kabiro.invalid",
      },
      () =>
        withTestDb(async (database) => {
          const f = await seedTicketWorkspace(database);
          const sql = database.client;
          const peer = await seedDeveloper(sql, f.projectID, f.userID, { name: "Peer" });
          const [baseSHA, commit, next] = [sha("a"), sha("d"), sha("b")];
          let [remote, connected, rejectNext] = [baseSHA, true, true];
          // Branch creation already grants Kabiro push authority on the protected branch.
          const branchWriters = new Set(["kabiro-control"]);
          const calls: string[] = [];
          const service = createWorkspaceSubmission(
            f.database,
            {
              connected: () => connected,
              parentOperation: async (_attemptID, input) => {
                calls.push(String(input.action));
                if (input.action === "workspace-git") {
                  const reqData = JSON.parse(String(input["data"] ?? "{}")) as { branch?: string };
                  return {
                    data: JSON.stringify({
                      branch: reqData.branch ?? "main",
                      head: baseSHA,
                      ahead: 0,
                      behind: 0,
                      files: rejectNext ? [] : [{ path: "app.ts", status: " M" }],
                    }),
                  };
                }
                if (rejectNext && input.action === "git-prepare-commit")
                  throw Error("workspace has no changes to commit");
                if (input.action === "git-push") {
                  if (!branchWriters.has("kabiro-control"))
                    throw new Error("protected branch denies Kabiro push: 403");
                  remote = commit;
                  return { remoteSHA: commit };
                }
                return { commitSHA: commit };
              },
            },
            { getBranch: async () => ({ name: "branch", headSha: remote }) },
            { username: "kabiro-control", password: "fixture-not-retained" },
          );
          const submitInput = (message = "Submit") => ({
            requestID: uid(),
            workspaceID: f.workspaceID,
            expectedHead: baseSHA,
            expectedRemoteHead: baseSHA,
            message,
          });
          try {
            await expect(service.submit(f.userID, submitInput())).rejects.toMatchObject({
              code: "conflict",
              status: 409,
            });
            rejectNext = false;
            remote = next;
            calls.length = 0;
            await expect(service.submit(peer, submitInput())).rejects.toMatchObject({
              code: "conflict",
              status: 409,
              message: "Ticket branch changed outside this submission. Nothing was force-pushed.",
            });
            expect(calls).toEqual(["workspace-git", "git-prepare-commit"]);
            expect(remote).toBe(next);
            remote = baseSHA;
            calls.length = 0;
            const req = submitInput("Submit reviewed shared source");
            const result = await service.submit(peer, req);
            expect(result).toMatchObject({
              state: "succeeded",
              commitSHA: commit,
              submittedBy: peer,
            });
            expect(calls).toEqual(["workspace-git", "git-prepare-commit", "git-push"]);
            connected = false;
            await expect(service.submit(peer, req)).rejects.toMatchObject({
              code: "conflict",
              status: 409,
            });
          } finally {
            await service.close();
          }

          const workspaceID = personalWorkspaceIdentity(f.projectID, f.userID).workspaceID;
          const personalSpec =
            '{"connectorURL":"https://owned-build.kabiro.invalid/internal/runtime-ready","egressHosts":[],"workerSelector":{},"environment":{"environment":"development","version":0,"secretKey":null}}';
          await sql`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,atespace,actor_name,spec,created_by) VALUES(${workspaceID},${f.projectID},'personal',${f.userID},'main',${baseSHA},${`proj-${f.projectID.replaceAll("-", "")}`},${`runtime-${workspaceID.replaceAll("-", "")}`},${personalSpec}::text::jsonb,${f.userID})`;
          const attemptID = workspaceID;
          let [mode, remoteHead] = ["ok" as "ok" | "rejected", baseSHA];
          const hub: Pick<RuntimeHub, "connected" | "parentOperation"> = {
            connected: (id) => id === attemptID || id === f.attemptID,
            async parentOperation(_id, operation) {
              const input = JSON.parse(String(operation["data"])) as { action: string };
              if (input.action === "fetch" || input.action === "push")
                expect(await personalGitRepository(f.database, operation.operationId)).toEqual({
                  repository: "https://owned-build.kabiro.invalid/owned/owned-build.git",
                  allowPush: input.action === "push",
                });
              if (mode === "rejected")
                throw new RuntimeParentOperationError("workspace-git", "Commit changes first");
              if (input.action === "diff") return { data: JSON.stringify({ diff: "+hello\n" }) };
              if (input.action === "commit") remoteHead = next;
              return { data: JSON.stringify({ head: remoteHead, branch: "main", files: [] }) };
            },
          };
          const git = createPersonalGit(f.database, hub);
          await expect(git.read(workspaceID, peer)).rejects.toThrow("Workspace not found");
          await expect(
            git.mutate(f.workspaceID, f.userID, "fetch", {
              commandID: uid(),
              expectedHead: baseSHA,
            }),
          ).rejects.toThrow("personal Workspaces");
          expect(await git.diff(workspaceID, f.userID, "README.md")).toEqual({ diff: "+hello\n" });
          expect(
            (
              await git.mutate(workspaceID, f.userID, "commit", {
                commandID: uid(),
                expectedHead: baseSHA,
                message: "Personal",
              })
            ).head,
          ).toBe(next);
          const fetchID = uid();
          await git.mutate(workspaceID, f.userID, "fetch", {
            commandID: fetchID,
            expectedHead: next,
          });
          expect(await personalGitRepository(f.database, fetchID)).toBeNull();
          mode = "rejected";
          await expect(
            git.mutate(workspaceID, f.userID, "pull", { commandID: uid(), expectedHead: next }),
          ).rejects.toThrow("Commit changes first");
          mode = "ok";
          await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
          await expect(
            git.mutate(workspaceID, f.userID, "fetch", { commandID: uid(), expectedHead: next }),
          ).rejects.toThrow("Developer access required");
        }),
    ),
  30_000,
);
