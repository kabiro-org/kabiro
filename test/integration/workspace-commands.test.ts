import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { emergencyAdministratorID } from "#auth/policy";
import { personalWorkspaceIdentity } from "#domain/digests";
import { hashConnectorToken, runtimeConnectorToken } from "#domain/runtime";
import { workspaceSSHUsername } from "#domain/workspace";
import {
  type RuntimeHub,
  RuntimeParentOperationError,
} from "../../apps/kabiro/src/coding/runtime/hub";
import { createWorkspaceCommands } from "../../apps/kabiro/src/coding/workspace/commands";
import { createDeveloperIDEEdge } from "../../apps/kabiro/src/coding/workspace/developer-ide-edge";
import { createDeveloperIDERuntime } from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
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
  withTempDir,
  withTestDb,
} from "../fixtures/integration-helpers";
import { createMockSubstrateStore, substrateFixture } from "../fixtures/substrate";

const noCompute = async (): Promise<never> => {
  throw new Error("Unexpected compute");
};

test(
  "Workspace shell commands, IDE edge grants, pause route, and SSH SSO identity policy",
  () =>
    withOwnedResource(substrateFixture, (f) =>
      withTempDir("kabiro-ide-int-", async (bundleDir) => {
        const sql = f.database.client;
        const guest = await seedDeveloper(sql, f.projectID, f.userID, { name: "Guest" });
        const actor = await f.createdActor();
        const store = createMockSubstrateStore(f.config.runtime, { onCreateActor: () => actor });
        const b = store.bucket(f.atespace);
        b.set("Atespace", structuredClone(f.space));
        b.set(`ActorTemplate:${f.template.metadata.name}`, structuredClone(f.template));
        b.set(`Actor:${actor.metadata.name}`, structuredClone(actor));
        const runtime = await f.controller(store.call);
        await sql`UPDATE kabiro.workspace SET actor_uid=${actor.metadata.uid}::uuid WHERE id=${f.attemptID}`;
        await runtime.start(f.projectID, f.userID);
        const native = new Map<string, Record<string, unknown>>();
        let pushEvent: ((m: unknown) => void) | undefined;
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
                    pushEvent = (m) => c.enqueue(enc.encode(`data: ${JSON.stringify(m)}\n\n`));
                    pushEvent({
                      type: "hello",
                      channels: [
                        { name: "source", kind: "source" },
                        { name: "ide", kind: "ide" },
                      ],
                    });
                    pushEvent({ type: "status", phase: "ready" });
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            if (u.pathname === "/operation" && req.method === "POST") {
              const m = (await req.json()) as {
                operationId: string;
                action: string;
                data: string;
              };
              const input = JSON.parse(m.data) as Record<string, unknown>;
              const id = String(input["id"]);
              if (m.action === "command-start")
                native.set(id, {
                  id,
                  digest: input["digest"] ?? "0".repeat(64),
                  state: "running",
                  pid: 123,
                  startedAt: new Date().toISOString(),
                  stdoutFrom: 0,
                  stderrFrom: 0,
                  stdoutNext: 0,
                  stderrNext: 0,
                  outputLost: false,
                });
              return Response.json({
                type: "operation-response",
                operationId: m.operationId,
                action: m.action,
                data: JSON.stringify(native.get(id)),
              });
            }
            return new Response("not found", { status: 404 });
          },
        });
        const tok = runtimeConnectorToken(f.secret, f.attemptID, 1);
        await f.hub.registerReady(
          {
            attemptID: f.attemptID,
            token: tok,
            actorUID: actor.metadata.uid,
            listenURL: `http://127.0.0.1:${fakeActor.port}`,
          },
          hashConnectorToken,
        );
        for (let i = 0; i < 20 && !f.hub.ready(f.attemptID); i++) await Bun.sleep(10);
        await sql`UPDATE kabiro.workspace SET state='ready', ready_at=now() WHERE id=${f.attemptID}`;

        const commands = createWorkspaceCommands(f.database, f.hub, runtime);
        const sources = createWorkspaceSourceController(f.database, f.hub);
        try {
          const id = uid();
          expect(
            await commands.start(f.userID, {
              requestID: id,
              workspaceID: f.workspaceID,
              command: "printf hello",
              env: {},
            }),
          ).toMatchObject({ commandID: id, state: "running", pid: 123 });
          const snap = Object.assign(native.get(id) ?? {}, {
            state: "exited",
            exitCode: 0,
            stdout: Buffer.from("hello world").toString("base64"),
            stdoutNext: 11,
          });
          pushEvent?.({ type: "command-state", commandCount: 0, data: JSON.stringify(snap) });
          await Bun.sleep(20);
          expect(
            await commands.read(f.userID, { commandID: id, stdout: 0, stderr: 0 }),
          ).toMatchObject({ state: "exited", exitCode: 0, stdout: "hello world" });
          await expect(
            commands.start(guest, {
              requestID: uid(),
              workspaceID: f.workspaceID,
              command: "whoami",
              env: {},
            }),
          ).rejects.toThrow("Workspace not found");

          await writeFile(
            join(bundleDir, "index.html"),
            "<html><head></head><body>ok</body></html>",
          );
          await writeFile(join(bundleDir, "chunk-ABCD1234.js"), "export const ok = 1;");
          const ideRuntime = createDeveloperIDERuntime(
            f.database,
            {
              ...runtime,
              processOutput: noCompute,
              processAction: noCompute,
              closeTerminal: noCompute,
            },
            f.hub,
            createRuntimeAccess(f.database, () => {}),
          );
          const edge = createDeveloperIDEEdge(
            f.database,
            bundleDir,
            sources,
            "https://kabiro.test",
            ideRuntime,
          );
          const sessionID = uid();
          await sql`INSERT INTO auth.session(id,token,user_id,login_method,authenticated_at,expires_at) VALUES(${sessionID},${uid()},${f.userID},'password',now(),now()+interval '1 hour')`;
          const grantURL = new URL(
            await edge.issue(f.userID, sessionID, true, f.workspaceID, "dark"),
          );
          const redeemed = await edge.route(new Request(grantURL.href));
          const cookie = redeemed.headers.get("set-cookie")?.split(";")[0] ?? "";
          expect([redeemed.status, cookie.includes("kabiro_editor_access=")]).toEqual([302, true]);

          const base = new URL(`/editor/${f.userID}/1/`, grantURL.origin);
          const doc = await edge.route(
            new Request(base.href, { headers: { cookie, accept: "text/html" } }),
          );
          expect([
            doc.status,
            (await doc.text()).includes(
              '<meta name="kabiro-origin" content="https://kabiro.test">',
            ),
          ]).toEqual([200, true]);
          expect(
            (
              await edge.route(
                new Request(`${base.href}%2e%2e/package.json`, { headers: { cookie } }),
              )
            ).status,
          ).toBe(404);
          const pauseRes = await ideRuntime.route(
            `/__kabiro/workspaces/${f.workspaceID}/runtime/pause`,
            new Request(
              `http://editor.invalid/__kabiro/workspaces/${f.workspaceID}/runtime/pause`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ requestID: uid() }),
              },
            ),
            {
              token: "tok",
              grant: { userID: f.userID, sessionID, expires: Date.now() + 60_000, embedded: true },
            },
          );
          expect(pauseRes?.status).toBe(202);
          await edge.revokeUser(f.userID);
          expect((await edge.route(new Request(base.href, { headers: { cookie } }))).status).toBe(
            401,
          );

          await sql`UPDATE kabiro.workspace SET state='ready' WHERE id=${f.attemptID}`;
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
          await sql`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,state,atespace,actor_name,actor_uid,ready_at,created_by)
            VALUES(${emWorkspaceID},${f.projectID},'personal',${emergencyAdministratorID},'main',${sha("a")},'ready',${f.atespace},${`runtime-${emWorkspaceID.replaceAll("-", "")}`},${uid()},now(),${emergencyAdministratorID})`;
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
            const authSsh = (fingerprint: string, wsID = f.workspaceID) =>
              sshGateway.authorize(
                new Request("http://127.0.0.1/internal/ssh-gateway/authorize", {
                  method: "POST",
                  headers: { "x-kabiro-ssh-gateway-secret": sshGateway.secret },
                  body: JSON.stringify({
                    username: workspaceSSHUsername(wsID),
                    fingerprint,
                  }),
                }),
              );
            expect((await authSsh("SHA256:reg")).status).toBe(401);
            await sql`UPDATE auth.session SET login_method='sso', authenticated_at=now()-interval '1 hour' WHERE id=${sessionID}`;
            expect((await authSsh("SHA256:reg")).status).toBe(200);
            await sql`INSERT INTO auth.session(id,token,user_id,login_method,authenticated_at,expires_at) VALUES(${uid()},${uid()},${emergencyAdministratorID},'password',now(),now()+interval '1 hour')`;
            expect((await authSsh("SHA256:em", emWorkspaceID)).status).toBe(200);
          } finally {
            await sshGateway.close();
          }
        } finally {
          await fakeActor.stop(true);
          await commands.close();
          await sources.close();
        }
      }),
    ),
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
          let [remote, connected, controlWriter, rejectNext] = [baseSHA, true, false, true];
          const calls: string[] = [];
          const service = createWorkspaceSubmission(
            f.database,
            {
              connected: () => connected,
              parentOperation: async (_attemptID, input) => {
                calls.push(String(input.action));
                if (rejectNext && input.action === "git-prepare-commit")
                  throw Error("workspace has no changes to commit");
                if (input.action === "git-push") {
                  if (!controlWriter) throw new Error("protected branch denies Kabiro push: 403");
                  remote = commit;
                  return { remoteSHA: commit };
                }
                return { commitSHA: commit };
              },
            },
            { getBranch: async () => ({ name: "branch", headSha: remote }) },
            { username: "kabiro-control", password: "fixture-not-retained" },
            {
              protect: async () => {
                controlWriter = true;
                calls.push("control-writer-confirmed");
              },
            },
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
            await withEnv({ KABIRO_FORGEJO_PUBLIC_URL: "http://owned-build.kabiro.invalid" }, () =>
              expect(service.submit(f.userID, submitInput())).rejects.toThrow("Native Git"),
            );
            rejectNext = false;
            calls.length = 0;
            const req = submitInput("Submit reviewed shared source");
            const result = await service.submit(peer, req);
            expect(result).toMatchObject({
              state: "succeeded",
              commitSHA: commit,
              submittedBy: peer,
            });
            connected = false;
            expect(await service.submit(peer, req)).toEqual(result);
            expect(calls).toEqual(["git-prepare-commit", "control-writer-confirmed", "git-push"]);
          } finally {
            await service.close();
          }

          const workspaceID = personalWorkspaceIdentity(f.projectID, f.userID).workspaceID;
          const personalSpec =
            '{"connectorURL":"wss://owned-build.kabiro.invalid/internal/runtime-connect","egressHosts":[],"workerSelector":{},"environment":{"environment":"development","version":0,"secretKey":null}}';
          await sql`INSERT INTO kabiro.workspace(id,project_id,kind,owner_user_id,branch,revision,state,ready_at,atespace,actor_name,spec,created_by) VALUES(${workspaceID},${f.projectID},'personal',${f.userID},'main',${baseSHA},'ready',now(),${`proj-${f.projectID.replaceAll("-", "")}`},${`runtime-${workspaceID.replaceAll("-", "")}`},${personalSpec}::text::jsonb,${f.userID})`;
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
