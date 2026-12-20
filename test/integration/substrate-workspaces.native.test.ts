import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { createServer } from "node:tls";
import { z } from "zod";
import { createDatabase } from "#db/client";
import { personalWorkspaceIdentity } from "#domain/digests";
import { runtimeIdentity } from "#domain/runtime";
import {
  createPersistentSubstrateControl,
  nativeRuntime,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { nativeRuntimeArchitecture } from "#runtime-kubernetes/substrate-profile";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-config";
import { createKabiroApplication } from "../../apps/kabiro/src/platform/server/application";
import { startKabiroLifecycle } from "../../apps/kabiro/src/platform/server/lifecycle";
import { startKabiroTransport } from "../../apps/kabiro/src/platform/server/transport";
import { nativeStarterImages } from "../../apps/kabiro/src/platform/setup/starter";
import { startLocalForgeGitServer } from "../fixtures/file-git";
import {
  applyEnv,
  initGitRepo,
  signInCookie,
  uid,
  withMockHttpServer,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { nativeProjectTemplate, ownedRuntimeConfiguration } from "../fixtures/native-project";
import { ownedPostgresServer, ownedTestDatabase } from "../fixtures/postgres-server";
import { ownedAttachmentS3 } from "../fixtures/private-objects";
import { callKabiroFunction, serverCall } from "../fixtures/server-functions";
import { substrateTestTransport } from "../fixtures/substrate";

const liveSchema = z.object({
  owner: z.string().regex(/^subadapter-[a-f0-9]+$/),
  kubeconfig: z.string(),
  context: z.string(),
  directory: z.string(),
  bridge: z.string(),
  endpoint: z.string(),
  caFile: z.string(),
  tokenFile: z.string(),
  provisionerTokenFile: z.string(),
  workloadImage: z.string().includes("@sha256:"),
  kabiroHostname: z.string(),
  kabiroPort: z.literal(443),
  certFile: z.string(),
  keyFile: z.string(),
  directIngress: z.boolean().default(false),
  ingressListenPort: z.number().int().min(1).max(65535).default(443),
  runtime: nativeRuntime,
});

test("fresh Workspace through authenticated KabiroApplication: native provisioning, checkout, readiness, pause/resume, and stop", async () => {
  const file = process.env["KABIRO_SUBSTRATE_WORKSPACES_NATIVE_FIXTURE"];
  if (!file) throw new Error("Explicit owned KABIRO_SUBSTRATE_WORKSPACES_NATIVE_FIXTURE required");
  const live = liveSchema.parse(await Bun.file(file).json());
  if (live.tokenFile === live.provisionerTokenFile)
    throw new Error("Separate Owner and Editor credentials required");
  if (process.platform !== "linux" || process.getuid?.() !== 1000 || process.getgid?.() !== 1000)
    throw new Error("Requires Linux UID/GID 1000");
  if (live.context !== `kind-${live.owner}`)
    throw new Error("Native Workspace fixture context ownership mismatch");

  const owner = await ownedPostgresServer();
  const target = await ownedTestDatabase(owner.identity, uid());
  const objectStore = await ownedAttachmentS3();
  const projectID = uid();
  const port = await withMockHttpServer(
    () => new Response(),
    ({ server }) => server.port,
  );
  if (!port) throw new Error("Listener address missing");
  const base = `http://127.0.0.1:${port}`;
  const connBase = { bridge: live.bridge, endpoint: live.endpoint, caFile: live.caFile };
  const editor = createPersistentSubstrateControl({ ...connBase, tokenFile: live.tokenFile });
  const atespace = `proj-${projectID.replaceAll("-", "")}`;
  const cfgFile = `${live.directory}/workspaces-config-${projectID}.json`;
  const installation: SubstrateInstallationConfiguration = {
    connection: { ...connBase, tokenFile: live.tokenFile },
    provisioner: { ...connBase, tokenFile: live.provisionerTokenFile },
    editorPrincipal: `user:system:serviceaccount:${live.owner}:kabiro-control`,
    connectorURL: `wss://${live.kabiroHostname}/internal/runtime-connect`,
    kabiroCAFile: live.caFile,
    workloadImage: live.workloadImage,
    profile: "nightly-20261109-975fb172241c",
    runtime: live.runtime,
    workerSelector: {
      "kabiro.runtime/profile": "nightly-20261109-975fb172241c",
      "kabiro.dev/deployment": live.owner,
    },
    egressHosts: [live.kabiroHostname],
  };

  let closeRelay: (() => Promise<void>) | undefined;
  let closeBackground: (() => Promise<void>) | undefined;
  let closeLocalForge: (() => Promise<void>) | undefined;
  let restoreEnv: (() => void) | undefined;
  let servers: ReturnType<typeof startKabiroTransport> = [];
  let database: ReturnType<typeof createDatabase> | undefined;
  const ingress = createServer(
    { cert: await readFile(live.certFile), key: await readFile(live.keyFile) },
    (socket) => {
      const backend = createConnection({ host: "127.0.0.1", port });
      socket.pipe(backend);
      backend.pipe(socket);
      socket.on("error", () => backend.destroy());
      backend.on("error", () => socket.destroy());
    },
  );

  try {
    await writeFile(cfgFile, JSON.stringify(installation), { mode: 0o600 });
    restoreEnv = applyEnv({
      ...ownedRuntimeConfiguration,
      DATABASE_URL: target.url,
      KUBECONFIG: live.kubeconfig,
      KABIRO_KUBERNETES_CONTEXT: live.context,
      KABIRO_HOST: "127.0.0.1",
      KABIRO_PORT: String(port),
      KABIRO_BASE_URL: base,
      KABIRO_AUTH_SECRET: "owned-native-workspaces-secret-at-least-32-chars",
      KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION: cfgFile,
    });
    await new Promise<void>((ok, err) => {
      ingress.once("error", err);
      ingress.listen(
        live.directIngress ? live.ingressListenPort : 0,
        live.directIngress ? "0.0.0.0" : "127.0.0.1",
        ok,
      );
    });
    const addr = ingress.address();
    if (!addr || typeof addr === "string") throw new Error("Ingress address missing");

    const parsed = parseSubstrateProjectTemplate(nativeProjectTemplate.content);
    const rawImages = process.env["KABIRO_STARTER_IMAGES"];
    const starterImages = nativeStarterImages(
      `linux/${nativeRuntimeArchitecture(live.runtime)}`,
      rawImages ? JSON.parse(rawImages) : undefined,
    );
    const work = parsed.containers.find((c) => c.name === "work");
    if (!work) throw new Error("Native runtime fixture has no work container");
    work.image = starterImages.development;
    parsed.containers = [work];
    parsed.volumes = parsed.volumes?.filter((v) => v.name === "source");
    parsed.snapshotConfig = { preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS" };
    const repo = `${live.directory}/project-${projectID}`;
    await initGitRepo(repo, {
      ".kabiro/actor-template.json": JSON.stringify(parsed),
      ".kabiro/system.json": JSON.stringify({
        version: 1,
        primaryApp: "web",
        apps: [
          { id: "web", label: "App", command: ["node", "server.mjs"], port: 4300, healthPath: "/" },
        ],
      }),
      "server.mjs":
        "import http from 'node:http';http.createServer((_,s)=>s.end('ok')).listen(4300,'127.0.0.1');\n",
    });
    const localForge = startLocalForgeGitServer(repo);
    closeLocalForge = localForge.close;

    database = createDatabase();
    const app = await createKabiroApplication();
    servers = startKabiroTransport(app);
    closeBackground = startKabiroLifecycle(app);
    if (!live.directIngress)
      closeRelay = await substrateTestTransport(
        `${live.directory}/relay/connection.sock`,
        addr.port,
      );

    const dev = await app.kabiroAuth.createManagedUser({
      name: "Native Developer",
      email: "native-developer@kabiro.local",
      password: "owned-native-developer-password",
    });
    const userID = z.uuid().parse(dev?.id);
    const workspaceID = personalWorkspaceIdentity(projectID, userID).workspaceID;
    const attemptID = runtimeIdentity(workspaceID, 1).attemptID;
    await database.client.begin(async (tx) => {
      await tx`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${projectID},${`native-${projectID}`},'Native',${localForge.repositoryURL},'main','.kabiro/actor-template.json',${userID})`;
      await tx`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${userID},'developer',${userID})`;
    });

    const cookie = await signInCookie(
      base,
      "native-developer@kabiro.local",
      "owned-native-developer-password",
    );
    const callFn = (name: Parameters<typeof callKabiroFunction>[1], arg: string) =>
      serverCall(callKabiroFunction(base, name, arg as never, { cookie }));
    expect(
      z.object({ id: z.uuid() }).parse(await callFn("startPersonalWorkspace", projectID)).id,
    ).toBe(attemptID);

    await eventually(
      async () =>
        (
          await fetch(`${base}/api/workspaces/${workspaceID}/source/read`, {
            method: "POST",
            headers: {
              cookie,
              origin: base,
              "x-kabiro-source-raw": "1",
              "x-kabiro-source-path": "server.mjs",
            },
          })
        ).status === 200,
      Boolean,
      "workspace source ready",
      90_000,
    );

    expect((await app.runtimeController.pause(attemptID))?.state).toBe("paused");
    expect(
      z.object({ id: z.uuid() }).parse(await callFn("startPersonalWorkspace", projectID)).id,
    ).toBe(attemptID);
    expect(
      z.object({ state: z.string() }).parse(await callFn("stopRuntimeAttempt", attemptID)).state,
    ).toBe("stopped");
    await expect(
      editor("GetActor", { actor: { atespace, name: `runtime-${attemptID.replaceAll("-", "")}` } }),
    ).rejects.toBeInstanceOf(SubstrateRPCError);
  } finally {
    await closeBackground?.();
    await closeLocalForge?.();
    for (const s of servers) await s.stop(true);
    await new Promise<void>((r) => ingress.close(() => r()));
    await closeRelay?.();
    await database?.client.end({ timeout: 2 });
    await objectStore.dispose();
    await target.dispose();
    await owner.dispose();
    await rm(cfgFile, { force: true });
    restoreEnv?.();
  }
}, 240_000);
