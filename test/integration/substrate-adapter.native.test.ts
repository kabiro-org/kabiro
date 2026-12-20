import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { hashConnectorToken } from "#domain/runtime";
import {
  createPersistentSubstrateControl,
  nativeRuntime,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { createRuntimeEnvironmentByActorEndpoint } from "../../apps/kabiro/src/coding/environments/runtime";
import { runtimeSourceCapability } from "../../apps/kabiro/src/coding/runtime/git-http";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import {
  substrateActorSelector,
  substrateTemplateSHA256,
} from "../../apps/kabiro/src/coding/runtime/substrate";
import { createInternalProtocol } from "../../apps/kabiro/src/platform/server/protocols";
import { readRepositoryFileAtRevision, startLocalForgeGitServer } from "../fixtures/file-git";
import { uid, withOwnedResource } from "../fixtures/integration-helpers";
import {
  nativeAdapterTemplate,
  substrateFixture,
  substrateTestTransport,
  withEnv,
} from "../fixtures/substrate";

const liveSchema = z.object({
  owner: z.string().regex(/^subadapter-[a-f0-9]+$/),
  kubeconfig: z.string(),
  context: z.string(),
  directory: z.string(),
  cli: z.string(),
  bridge: z.string(),
  endpoint: z.string(),
  caFile: z.string(),
  tokenFile: z.string(),
  wrongAudienceFile: z.string(),
  workloadImage: z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/),
  repositoryDirectory: z.string().refine(isAbsolute, "Owned repository must be an absolute path"),
  sourceRevision: z.string().regex(/^[a-f0-9]{40}$/),
  relaySocket: z.string(),
  kabiroHostname: z.string(),
  kabiroPort: z.number(),
  kabiroListenPort: z.number().optional(),
  certFile: z.string(),
  keyFile: z.string(),
  runtime: nativeRuntime,
});

const quote = (value: string) => `'${value.replace(/'/g, "'\"'\"'")}'`;

async function runCmd(argv: string[], input?: unknown) {
  const p = Bun.spawn(argv, {
    stdin: input ? new Blob([JSON.stringify(input)]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code) throw new Error(`${argv[0]} ${argv.at(-1)} failed: ${stderr.slice(-2000)}`);
  return stdout;
}

async function pollUntil(check: () => Promise<boolean>, timeoutMs: number, intervalMs = 200) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    if (await check()) return true;
    await Bun.sleep(intervalMs);
  }
  return false;
}

test("owned native Substrate adapter gRPC/Connector registration/Suspend/Resume/Delete", async () => {
  const file = process.env["KABIRO_SUBSTRATE_NATIVE_FIXTURE"];
  if (!file)
    throw new Error("KABIRO_SUBSTRATE_NATIVE_FIXTURE must name a prepared, owned native fixture");
  const live = liveSchema.parse(await Bun.file(file).json());
  if (live.context !== `kind-${live.owner}`)
    throw new Error("Native fixture context ownership mismatch");
  if (live.relaySocket !== `${live.directory}/relay/connection.sock`)
    throw new Error("Owned relay socket path differs");
  const repository = pathToFileURL(resolve(live.repositoryDirectory)).href;
  const projectTemplateContent = await readRepositoryFileAtRevision(
    repository,
    live.sourceRevision,
    ".kabiro/actor-template.json",
  );

  await withOwnedResource(
    () => substrateFixture(live.sourceRevision),
    (f) =>
      withEnv(
        { KABIRO_AUTH_SECRET: "owned-native-adapter-source-signing-secret-not-production" },
        async () => {
          const sql = f.database.client;
          const k = ["kubectl", "--kubeconfig", live.kubeconfig, "--context", live.context];
          const cli = [
            live.cli,
            "--kubeconfig",
            live.kubeconfig,
            "--context",
            live.context,
            "-o",
            "json",
          ];
          const secret = "owned-native-secret";
          const kabiroOrigin = `https://${live.kabiroHostname}:${live.kabiroPort}`;
          const connectorURL = `${kabiroOrigin.replace("https:", "wss:")}/internal/runtime-connect`;
          let c: ReturnType<typeof f.execution> | undefined;
          let server: ReturnType<typeof Bun.serve<RuntimeSocketData>> | undefined;
          let closeRelay: (() => Promise<void>) | undefined;
          let originalUID: string | undefined;
          let spaceCreated = false;
          const roles = new Set<string>();
          const connections: Array<{ role: string; id: string }> = [];
          const phases: unknown[] = [];

          const localForge = startLocalForgeGitServer(resolve(live.repositoryDirectory));
          try {
            await sql`UPDATE kabiro.project SET repository_url=${localForge.repositoryURL} WHERE id=${f.projectID}`;
            const labels = substrateActorSelector(secret, f.attemptID);
            const { template, projectTemplate } = nativeAdapterTemplate({
              secret,
              atespace: f.atespace,
              attemptID: f.attemptID,
              workspaceID: f.workspaceID,
              projectID: f.projectID,
              revision: live.sourceRevision,
              branch: f.branch,
              connectorURL,
              repositoryURL: `${kabiroOrigin}/internal/runtime-source/${f.attemptID}/${runtimeSourceCapability(f.attemptID)}`,
              kabiroCA: await readFile(live.certFile, "utf8"),
              workloadImage: live.workloadImage,
              workerSelector: labels,
              projectTemplateContent,
            });
            const templateSHA256 = substrateTemplateSHA256(template);
            await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,created_by,atespace,actor_name,template_name,spec)
            VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.kind === "ticket" ? f.changeID : null},1,${live.sourceRevision},'starting',${f.userID},${f.atespace},${`runtime-${f.attemptID.replaceAll("-", "")}`},'runtime',${JSON.stringify({ connectorURL, egressHosts: [], workerSelector: labels, branch: f.branch, environment: { environment: "development", version: 0, secretKey: null }, projectTemplate })}::text::jsonb)`;
            const runtimeEnvironmentByActorEndpoint = createRuntimeEnvironmentByActorEndpoint(
              f.database,
              {
                configured: false,
                read: async () => undefined,
                create: async () => {
                  throw Error("No credentials");
                },
              },
              secret,
              { sourceConnected: (id) => f.hub.sourceConnected(id) },
            );
            const internal = createInternalProtocol({
              database: f.database,
              kabiroOrigin,
              forgeConfig: localForge.forgeConfig,
              runtimeEnvironmentByActorEndpoint,
            } as Parameters<typeof createInternalProtocol>[0]);
            server = Bun.serve<RuntimeSocketData>({
              hostname: "0.0.0.0",
              port: live.kabiroListenPort ?? live.kabiroPort,
              tls: { cert: Bun.file(live.certFile), key: Bun.file(live.keyFile) },
              async fetch(request, srv) {
                const path = new URL(request.url).pathname;
                if (
                  path.startsWith("/internal/runtime-source/") ||
                  path.startsWith("/internal/runtime-environment/")
                )
                  return internal(request);
                if (path !== "/internal/runtime-connect")
                  return new Response(null, { status: 404 });
                const data = f.hub.authorize(request, hashConnectorToken);
                if (!data || !c) {
                  phases.push({
                    rejected: "capability/UID/generation",
                    role: request.headers.get("x-kabiro-connector-role"),
                    actorUID: request.headers.get("x-kabiro-runtime-actor-uid"),
                  });
                  return new Response("Unauthorized", { status: 401 });
                }
                return srv.upgrade(request, {
                  data,
                  headers: { "sec-websocket-protocol": RuntimeHub.protocol() },
                })
                  ? undefined
                  : new Response("Upgrade failed", { status: 500 });
              },
              websocket: {
                open(socket) {
                  if (socket.data.kind === "connector") {
                    roles.add(socket.data.role);
                    connections.push({ role: socket.data.role, id: uid() });
                  }
                  f.hub.open(socket);
                },
                message(socket, message) {
                  phases.push(JSON.parse(String(message)));
                  f.hub.message(socket, message);
                },
                close(socket) {
                  f.hub.close(socket);
                },
              },
            });
            closeRelay = await substrateTestTransport(
              live.relaySocket,
              live.kabiroListenPort ?? live.kabiroPort,
            );
            const actors = z
              .object({ actors: z.array(z.unknown()).optional() })
              .parse(JSON.parse(await runCmd([...cli, "get", "actors", "--all-atespaces"])));
            if (actors.actors?.length)
              throw new Error("Owned proof pool must have no retained Actors before relabeling");
            const pool = JSON.parse(
              await runCmd([
                ...k,
                "get",
                "workerpool",
                "adapter-worker",
                "-n",
                live.owner,
                "-o",
                "json",
              ]),
            );
            await runCmd([
              ...k,
              "label",
              "workerpool",
              "adapter-worker",
              "-n",
              live.owner,
              "--overwrite",
              `--resource-version=${pool.metadata.resourceVersion}`,
              ...Object.entries(labels).map(([key, val]) => `${key}=${val}`),
            ]);
            const space = JSON.parse(await runCmd([...cli, "create", "atespace", f.atespace]));
            spaceCreated = true;
            const actualTemplate = JSON.parse(
              await runCmd([...cli, "create", "actor-template", "-f", "-"], template),
            );
            expect(substrateTemplateSHA256(actualTemplate)).toBe(templateSHA256);
            await runCmd([...cli, "create", "access-policy", "-a", f.atespace, "-f", "-"], {
              bindings: [
                {
                  role: "editor",
                  members: [`user:system:serviceaccount:${live.owner}:kabiro-substrate-control`],
                },
              ],
            });
            Object.assign(f.config, {
              connection: {
                bridge: live.bridge,
                endpoint: live.endpoint,
                caFile: live.caFile,
                tokenFile: live.tokenFile,
              },
              connectorURL,
              environment: { version: 0, secretKey: null },
              workerSelector: labels,
              atespaceUID: space.metadata.uid,
              templateUID: actualTemplate.metadata.uid,
              templateVersion: actualTemplate.metadata.version,
              templateSHA256: substrateTemplateSHA256(actualTemplate),
              runtime: live.runtime,
            });
            const rpc = createPersistentSubstrateControl(f.config.connection);
            const wrongAudience = createPersistentSubstrateControl({
              ...f.config.connection,
              tokenFile: live.wrongAudienceFile,
            });
            await expect(
              wrongAudience("GetActorTemplate", {
                actorTemplate: { atespace: f.atespace, name: "runtime" },
              }),
            ).rejects.toBeInstanceOf(SubstrateRPCError);
            c = f.execution();
            expect(await c.start(f.userID)).toBe(f.attemptID);
            const exec = c;
            originalUID = (await exec.get()).actorUID;
            if (!originalUID) throw new Error("Kabiro did not retain the native Actor UID");
            await pollUntil(async () => (await exec.get()).state === "ACTOR_STATE_RUNNING", 60_000);
            expect((await exec.get()).state).toBe("ACTOR_STATE_RUNNING");
            const actorRef = {
              atespace: f.atespace,
              name: `runtime-${f.attemptID.replaceAll("-", "")}`,
            };
            const metadata = z
              .object({ metadata: z.object({ uid: z.uuid(), version: z.string() }) })
              .parse(await rpc("GetActor", { actor: actorRef })).metadata;
            for (const options of [
              { uid: uid(), version: metadata.version },
              { uid: metadata.uid, version: String(BigInt(metadata.version) + 100n) },
            ])
              await expect(rpc("DeleteActor", { actor: actorRef, options })).rejects.toBeInstanceOf(
                SubstrateRPCError,
              );
            expect(
              z
                .object({ metadata: z.object({ uid: z.uuid() }) })
                .parse(await rpc("GetActor", { actor: actorRef })).metadata.uid,
            ).toBe(originalUID);
            await pollUntil(async () => roles.size >= 2, 60_000);
            await writeFile(
              `${live.directory}/connector-observation.json`,
              JSON.stringify(
                { roles: [...roles], phases, attemptID: f.attemptID, originalUID },
                null,
                2,
              ),
            );
            expect([[...roles].sort(), f.hub.sourceConnected(f.attemptID)]).toEqual([
              ["child", "parent"],
              true,
            ]);

            const cmdSchema = z.object({
              id: z.uuid(),
              digest: z.string(),
              state: z.string(),
              exitCode: z.number().optional(),
              stdout: z.string().optional(),
              stderr: z.string().optional(),
              outputLost: z.boolean(),
            });
            const workCommand = async (command: string) => {
              const [id, digest] = [uid(), createHash("sha256").update(command).digest("hex")];
              const req = async (action: string, data: unknown) => {
                const reply = await f.hub.childRequest(f.attemptID, {
                  operationId: uid(),
                  action,
                  data: JSON.stringify(data),
                });
                if (!reply) throw Error("Native ROOTFS probe command outcome is unconfirmed");
                return cmdSchema.parse(JSON.parse(reply));
              };
              let result = await req("command-start", { id, digest, command, env: {} });
              await pollUntil(
                async () => {
                  if (!["starting", "running"].includes(result.state)) return true;
                  result = await req("command-read", { id });
                  return !["starting", "running"].includes(result.state);
                },
                30_000,
                100,
              );
              result = await req("command-read", { id });
              expect(result).toMatchObject({ id, digest, state: "exited", outputLost: false });
              expect(result.exitCode, Buffer.from(result.stderr ?? "", "base64").toString()).toBe(
                0,
              );
              return JSON.parse(Buffer.from(result.stdout ?? "", "base64").toString());
            };

            const markerName = `kabiro-rootfs-${f.attemptID}.json`;
            const beforeRootFS = await workCommand(
              `node -e ${quote(
                `const fs=require("node:fs"),crypto=require("node:crypto"),home=require("node:os").userInfo().homedir,path=require("node:path").join(home,${JSON.stringify(markerName)});` +
                  `if(home==="/tmp"||home.startsWith("/workspace"))throw Error("ROOTFS probe requires an image-backed home outside Source and tmpfs");` +
                  `if(fs.existsSync(path))throw Error("Observe original owned ROOTFS probe");` +
                  `const value=crypto.randomUUID();fs.writeFileSync(path,value,{flag:"wx",mode:384});` +
                  `console.log(JSON.stringify({path,value,user:process.getuid(),mtime:fs.statSync(path,{bigint:true}).mtimeNs.toString(),boot:fs.readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim(),tmpMount:fs.readFileSync("/proc/self/mountinfo","utf8").split("\\n").filter(line=>line.split(" ")[4]==="/tmp")}));`,
              )}`,
            );
            expect(beforeRootFS.user).toBe(1000);
            await writeFile(
              `${live.directory}/rootfs-probe-before.json`,
              JSON.stringify(beforeRootFS, null, 2),
              { mode: 0o600 },
            );
            await exec.suspend();
            expect(await exec.get()).toMatchObject({ state: "ACTOR_STATE_SUSPENDED" });
            type ObservedActor = {
              metadata: { uid: string };
              status: {
                state: string;
                assignedNode?: string;
                lastAssignedGeneration?: number;
                snapshots: Array<{
                  uuid: string;
                  generation: number;
                  actorTemplateUid: string;
                  fidelity: string;
                  durableSnapshot: { state: string };
                  locality?: string;
                }>;
              };
            };
            const suspendedActor = (await rpc("GetActor", { actor: actorRef })) as ObservedActor;
            expect(suspendedActor.metadata.uid).toBe(originalUID);
            const snapshot = suspendedActor.status.snapshots.find(
              (s) => s.generation === suspendedActor.status.lastAssignedGeneration,
            );
            expect(snapshot).toMatchObject({
              actorTemplateUid: actualTemplate.metadata.uid,
              fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
              durableSnapshot: { state: "SNAPSHOT_STORAGE_STATE_COMPLETED" },
            });
            if (!snapshot) throw new Error("Pause snapshot missing");
            await writeFile(
              `${live.directory}/rootfs-durable-snapshot.json`,
              JSON.stringify(snapshot, null, 2),
              { mode: 0o600 },
            );
            const actorUID = originalUID;
            const detached = await pollUntil(
              async () => {
                const observed = (await rpc("GetActor", { actor: actorRef })) as ObservedActor;
                expect([observed.metadata.uid, observed.status.state]).toEqual([
                  actorUID,
                  "ACTOR_STATE_SUSPENDED",
                ]);
                const current = observed.status.snapshots.find(
                  (item) => item.uuid === snapshot.uuid,
                );
                expect(current).toBeDefined();
                return Boolean(!observed.status.assignedNode && current && !current.locality);
              },
              180_000,
              1_000,
            );
            expect(detached).toBe(true);
            await exec.resume(f.userID);
            expect((await exec.get()).actorUID).toBe(originalUID);
            const reconnected = () =>
              ["parent", "child"].every(
                (role) => connections.filter((conn) => conn.role === role).length >= 2,
              );
            await pollUntil(async () => reconnected(), 30_000);
            expect(reconnected()).toBe(true);
            const afterRootFS = await workCommand(
              `node -e ${quote(`const fs=require("node:fs"),path=${JSON.stringify(beforeRootFS.path)};console.log(JSON.stringify({value:fs.readFileSync(path,"utf8"),mtime:fs.statSync(path,{bigint:true}).mtimeNs.toString(),boot:fs.readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim()}));`)}`,
            );
            expect([afterRootFS.value, afterRootFS.mtime]).toEqual([
              beforeRootFS.value,
              beforeRootFS.mtime,
            ]);
            expect(afterRootFS.boot).not.toBe(beforeRootFS.boot);
            await exec.stop();
            expect((await exec.get()).state).toBe("deleted");
            await writeFile(
              `${live.directory}/native-result.json`,
              JSON.stringify(
                {
                  passed: roles.size === 2,
                  grpcLifecyclePassed: true,
                  nativeDeletePreconditionsPassed: true,
                  coldReconnectPassed: reconnected(),
                  upstreamDetachConfirmed: detached,
                  rootFSFileAndNanosecondMtimePreserved: true,
                  coldBootIdentityChanged: true,
                  rootFSProbe: { before: beforeRootFS, after: afterRootFS },
                  connections,
                  templateSHA256,
                  workloadImage: live.workloadImage,
                  projectTemplateSHA256: projectTemplate.sha256,
                  nativeDirectContainers: true,
                  parentWorkflowReady: false,
                  attemptID: f.attemptID,
                  originalUID,
                  checkpoint: snapshot,
                  roles: [...roles],
                  fullKabiroE2E: false,
                  toolchainQualified: false,
                },
                null,
                2,
              ),
            );
            await chmod(`${live.directory}/native-result.json`, 0o600);
            expect(await rpc("GetAtespace", { atespace: { name: f.atespace } })).toBeTruthy();
            expect([...roles].sort()).toEqual(["child", "parent"]);
          } finally {
            if (c && originalUID) await c.stop().catch(() => undefined);
            await localForge.close();
            await server?.stop(true);
            await closeRelay?.();
            if (spaceCreated)
              await writeFile(
                `${live.directory}/native-owned-space.json`,
                JSON.stringify({
                  atespace: f.atespace,
                  template: "runtime",
                  attemptID: f.attemptID,
                  actorUID: originalUID,
                }),
              );
          }
        },
      ),
  );
}, 300_000);
