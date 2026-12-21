import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  hashConnectorToken,
  runtimeConnectorToken,
  runtimeProjectEntryToken,
} from "#domain/runtime";
import { runtimeAttemptSchema } from "../../apps/kabiro/src/coding/runtime/contracts";
import {
  authorizeRuntimeSourceIn,
  createSubstrateLifecycle,
  ephemeralActors,
  substrateStagingOwner,
} from "../../apps/kabiro/src/coding/runtime/substrate";
import { createRuntimeBootstrapEndpoint } from "../../apps/kabiro/src/coding/runtime/substrate-bootstrap";
import { warmBaseTagName } from "../../apps/kabiro/src/coding/runtime/substrate-config";
import {
  createSubstrateControl,
  SubstrateRPCError,
} from "../../apps/kabiro/src/coding/runtime/substrate-control";
import { substrateBootstrapCA } from "../../apps/kabiro/src/coding/runtime/substrate-template";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { appRuntimeOrigin } from "../../apps/kabiro/src/shared/runtime-origins";
import { startLocalForgeGitServer } from "../fixtures/file-git";
import {
  initGitRepo,
  seedDeveloper,
  seedUser,
  seedVerification,
  uid,
  withOwnedResource,
  withTempDir,
  writeFixtureCa,
} from "../fixtures/integration-helpers";
import { nativeProjectTemplate } from "../fixtures/native-project";
import {
  createMockSubstrateStore,
  makeRuntimeSocket,
  makeSubstrateRuntime,
  substrateFixture,
  substrateInstallConfig,
  withEnv,
} from "../fixtures/substrate";

const secret = "owned-native-secret";
const webSystemJson = JSON.stringify({
  version: 1,
  primaryApp: "web",
  apps: [{ id: "web", label: "Web", command: ["node", "server.mjs"], port: 4300, healthPath: "/" }],
});

function withRepoSubstrate<T>(
  opts: { files?: Record<string, string>; kind?: "personal" | "ticket" },
  run: (ctx: {
    f: Awaited<ReturnType<typeof substrateFixture>>;
    dir: string;
    ca: string;
    revision: string;
    forge: ReturnType<typeof startLocalForgeGitServer>;
  }) => Promise<T>,
) {
  return withTempDir("kabiro-sub-", async (dir) => {
    const repo = join(dir, "repository");
    const files = opts.files ?? {
      README: "boot\n",
      [nativeProjectTemplate.path]: nativeProjectTemplate.content,
      ".kabiro/system.json": webSystemJson,
    };
    const revision = await initGitRepo(repo, files);
    const ca = await writeFixtureCa(dir, "ca.pem");
    return withOwnedResource(
      () => substrateFixture(revision, opts.kind ?? "personal"),
      async (f) => {
        const forge = startLocalForgeGitServer(repo);
        try {
          await f.database
            .client`UPDATE kabiro.project SET repository_url=${forge.repositoryURL} WHERE id=${f.projectID}`;
          return await run({ f, dir, ca, revision, forge });
        } finally {
          await forge.close();
          for (const a of await f.database.client<
            { id: string }[]
          >`SELECT id FROM kabiro.workspace WHERE project_id=${f.projectID}`)
            f.hub.revoke(a.id);
        }
      },
    );
  });
}

test(
  "Workspace bootstrap carries registry CA, recovers lost Create replies, publishes App origins, and enforces Source RBAC + Suspend/Resume",
  () =>
    withRepoSubstrate({}, async ({ f, dir, ca }) => {
      // Registry CA rejects private keys and appends public certs.
      const registryCA = "-----BEGIN CERTIFICATE-----\nowned-ca\n-----END CERTIFICATE-----\n";
      const caFile = join(dir, "registry-ca.pem");
      await writeFile(caFile, `${registryCA}-----BEGIN PRIVATE KEY-----\ninvalid`);
      await withEnv({ KABIRO_REGISTRY_CA_FILE: caFile }, async () => {
        expect(() => substrateBootstrapCA(ca)).toThrow(/public certificates only/);
        await writeFile(caFile, registryCA);
        expect(substrateBootstrapCA(ca)).toContain(registryCA.trim());
      });

      // Lost CreateAtespace recovers idempotently; bootstrap returns channels + KABIRO_APP_ORIGINS.
      let lose: string | undefined = "CreateAtespace";
      const store = createMockSubstrateStore(f.config.runtime, {
        shouldLose: (m) => {
          if (m !== lose) return undefined;
          lose = undefined;
          return `lost ${m}`;
        },
      });
      const config = substrateInstallConfig(f, ca);
      const runtime = makeSubstrateRuntime(f, config, store.call);
      await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
        "lost CreateAtespace",
      );
      const started = await runtime.start(f.projectID, f.userID, f.workspaceID);
      if (!started) throw new Error("Attempt missing");
      expect(runtimeAttemptSchema.parse(JSON.parse(JSON.stringify(started))).native).toMatchObject({
        engine: "substrate",
        state: "ACTOR_STATE_RUNNING",
      });
      expect([store.creates.get("Atespace"), store.creates.get("Actor")]).toEqual([1, 1]);

      const [row] = await f.database.client<
        { uid: string }[]
      >`SELECT actor_uid AS uid FROM kabiro.workspace WHERE id=${started.id}`;
      const endpoint = createRuntimeBootstrapEndpoint(
        f.database,
        {
          configured: false,
          read: async () => undefined,
          create: async () => {
            throw new Error("No credentials");
          },
          renew: async () => {},
        },
        secret,
      );
      const res = await endpoint(
        new Request("https://kabiro.test/internal/runtime-bootstrap", {
          headers: {
            authorization: `Bearer ${runtimeProjectEntryToken(secret, f.projectID, "work")}`,
            "X-Kabiro-Project-ID": f.projectID,
            "X-Kabiro-Runtime-Actor-UID": row?.uid ?? "",
            "X-Kabiro-Runtime-Container": "work",
          },
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        assignment: {
          runtimeAttemptId: string;
          channels: Array<{ name: string }>;
          processes: Array<{ name: string; env?: Record<string, string> }>;
        };
      };
      expect(body.assignment.runtimeAttemptId).toBe(started.id);
      expect(body.assignment.channels.map((c) => c.name)).toEqual(["ide", "app", "agent"]);
      expect(
        body.assignment.processes.find((p) => p.name === "app")?.env?.["KABIRO_APP_ORIGINS"],
      ).toBe(
        JSON.stringify({
          "4300": appRuntimeOrigin(
            `https://${new URL(config.connectorURL).host}`,
            started.id,
            "app",
          ),
        }),
      );
      expect(
        (await endpoint(new Request("https://kabiro.test/internal/runtime-bootstrap"))).status,
      ).toBe(401);

      // Connector token/UID authorization + personal Source RBAC.
      const headers = {
        authorization: `Bearer ${runtimeConnectorToken(secret, started.id, 1)}`,
        "x-kabiro-runtime-attempt": started.id,
        "x-kabiro-runtime-generation": "1",
        "x-kabiro-runtime-actor-uid": row?.uid ?? "",
      };
      const connReq = () =>
        new Request("https://kabiro.test/internal/runtime-connect", { headers });
      expect(f.hub.authorize(connReq(), hashConnectorToken)).not.toBeNull();
      headers["x-kabiro-runtime-actor-uid"] = uid();
      expect(f.hub.authorize(connReq(), hashConnectorToken)).toBeNull();
      headers["x-kabiro-runtime-actor-uid"] = row?.uid ?? "";

      f.hub.sourceConnected = () => true;
      f.hub.request = async () => Response.json({ confirmed: true });
      const source = createWorkspaceSourceController(f.database, f.hub);
      try {
        const sock = makeRuntimeSocket({
          kind: "connector",
          attemptID: started.id,
          generation: 1,
        });
        f.hub.open(sock);
        f.hub.message(
          sock,
          JSON.stringify({
            type: "hello",
            channels: [
              { name: "source", kind: "source" },
              { name: "ide", kind: "ide" },
            ],
          }),
        );
        await runtime.status(started.id, "ready");
        const writeReq = () =>
          new Request("https://kabiro.test/source/write", {
            method: "POST",
            headers: {
              "content-type": "application/octet-stream",
              "x-kabiro-source-raw": "1",
              "x-kabiro-source-path": "private.txt",
              "x-kabiro-source-version": "",
            },
            body: new TextEncoder().encode("owned"),
          });
        expect((await source.forward(f.workspaceID, f.userID, "write", writeReq())).status).toBe(
          200,
        );
        const other = await seedDeveloper(f.database.client, f.projectID, f.userID, {
          name: "Other",
        });
        await expect(source.forward(f.workspaceID, other, "write", writeReq())).rejects.toThrow(
          "Workspace not found",
        );
      } finally {
        await source.close();
      }

      // Suspend -> Resume -> Stop revokes connector tokens.
      expect((await runtime.pause(started.id))?.state).toBe("paused");
      expect((await runtime.resumeForApp(started.id, f.userID))?.native?.state).toBe(
        "ACTOR_STATE_RUNNING",
      );
      expect((await runtime.stop(started.id))?.state).toBe("stopped");
      expect(f.hub.authorize(connReq(), hashConnectorToken)).toBeNull();
    }),
  60_000,
);

test(
  "Staging, Publication, and Verification enforce capacity retry, promotion replacement, TLS egress, and secret stripping",
  () =>
    withRepoSubstrate({ kind: "ticket" }, async ({ f, ca, revision, forge }) => {
      const sql = f.database.client;
      let resumeFailure: Error | undefined = new SubstrateRPCError("ResourceExhausted", "capacity");
      const store = createMockSubstrateStore(f.config.runtime, {
        onResume: async (actor, save) => {
          if (!resumeFailure) return undefined;
          save(actor);
          throw resumeFailure;
        },
      });
      const config = {
        ...substrateInstallConfig(f, ca),
        egressHosts: ["git.native.test"],
      };
      const runtime = makeSubstrateRuntime(f, config, store.call);
      const attempt1 = substrateStagingOwner(f.projectID);
      await expect(runtime.ensureStaging(f.projectID, uid())).rejects.toThrow();
      await expect(runtime.ensureStaging(f.projectID, f.userID)).rejects.toBe(resumeFailure);
      expect((await runtime.get(attempt1))?.state).toBe("failed");
      expect((await runtime.stop(attempt1))?.state).toBe("stopped");
      resumeFailure = undefined;

      // Staging restart succeeds, allows member resume, and supports replacement after merge.
      const original = await runtime.ensureStaging(f.projectID, f.userID);
      if (!original) throw new Error("Staging missing");
      expect(
        await f.database.db.transaction((tx) => authorizeRuntimeSourceIn(tx, original.id)),
      ).toBe(forge.repositoryURL);
      const outsider = await seedUser(sql, { name: "Outsider" });
      await expect(runtime.resumeForApp(original.id, outsider)).rejects.toThrow();

      const reviewID = uid();
      const verificationID = await seedVerification(sql, f.changeID, revision, f.userID);
      await sql`UPDATE kabiro.verification SET review_id=${reviewID},review_state='passed',review_result='{"verdict":"passed"}'::jsonb,updated_at=now() WHERE id=${verificationID}`;
      await sql`UPDATE kabiro.ticket SET delivery_state='delivered',pr_number=COALESCE(pr_number,1),merge_sha=${revision},delivered_at=now(),state='done',updated_at=now() WHERE id=${f.changeID}`;
      const replacement = await runtime.startStagingReplacement(f.changeID, f.userID);
      if (!replacement) throw new Error("Replacement missing");
      f.hub.ready = () => true;
      f.hub.appChannels = () => ["app"];
      f.hub.processes = () => [{ name: "app", state: "running", output: "" }];
      await runtime.status(replacement.id, "ready");
      expect([
        (
          await sql`SELECT staging_workspace_id AS id FROM kabiro.project WHERE id=${f.projectID}`
        )[0]?.["id"],
        (await runtime.get(replacement.id))?.state,
        (await runtime.stop(original.id))?.state,
      ]).toEqual([original.id, "ready", "stopped"]);

      // Publication & Verification enforce TLS egress and never persist runner tokens in spec.
      const [pubID, verID] = [uid(), uid()];
      const repoURL = `${forge.origin}/${process.env["KABIRO_FORGEJO_OWNER"]}/repository.git`;
      await withEnv(
        {
          KABIRO_FORGEJO_API_URL: `${forge.origin}/api/v1/`,
          KABIRO_FORGEJO_PUBLIC_URL: "http://git.native.test",
        },
        async () => {
          await sql`UPDATE kabiro.project SET repository_url=${repoURL} WHERE id=${f.projectID}`;
          await sql`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,state,run_id,runner_uuid,runner_token,job_handle,created_by)
          VALUES(${pubID},${f.projectID},${uid()},'1.2.3',${revision},'Fixture','running',1,${uid()},'secret-pub-token','pub-job',${f.userID})`;
          await expect(runtime.startPublication(pubID, f.userID)).rejects.toThrow("TLS");
          process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://git.native.test";
          const pubAttempt = await runtime.startPublication(pubID, f.userID);
          expect(pubAttempt?.runtimeKind).toBe("publication");
          expect(JSON.stringify(ephemeralActors.get(pubID)?.spec ?? {})).not.toContain(
            "secret-pub-token",
          );
          expect((await runtime.stop(pubAttempt?.id ?? ""))?.state).toBe("stopped");

          await sql`DELETE FROM kabiro.verification WHERE ticket_id=${f.changeID}`;
          await sql`UPDATE kabiro.ticket SET delivery_state='verifying',head_sha=${revision} WHERE id=${f.changeID}`;
          await sql`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,pr_number,action_run_id,created_by,runner_uuid,runner_token,runner_job_handle)
          VALUES(${verID},${f.changeID},${revision},1,1,${f.userID},${uid()},'secret-ver-token','ver-job')`;
          const verAttempt = await runtime.startVerification(verID, f.userID);
          expect(verAttempt?.state).toBe("starting");
          expect(JSON.stringify(ephemeralActors.get(verID)?.spec ?? {})).not.toContain(
            "secret-ver-token",
          );
          expect((await runtime.stop(verAttempt?.id ?? ""))?.state).toBe("stopped");
        },
      );
    }),
  60_000,
);

test("Clean warm-base seeding rejects MEMORY and stateful sidecar templates, forks safely under ROOTFS, falls back cold, and rejects UID tampering", async () => {
  // 0a. MEMORY fidelity templates are unconditionally rejected.
  await withRepoSubstrate({}, async ({ f, ca }) => {
    const store = createMockSubstrateStore(f.config.runtime);
    const runtime = makeSubstrateRuntime(f, substrateInstallConfig(f, ca), store.call);
    await expect(runtime.seedWarmBase(f.projectID, f.userID)).rejects.toThrow(
      "SNAPSHOT_FIDELITY_ROOTFS",
    );
  });

  // 0b. ROOTFS templates with stateful sidecars mounting durableDir volumes are also rejected.
  const statefulRootfsTemplate = {
    ...(JSON.parse(nativeProjectTemplate.content) as Record<string, unknown>),
    snapshotConfig: {
      preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS",
      goldenSnapshotMode: "GOLDEN_SNAPSHOT_MODE_DISABLED",
    },
  };
  await withRepoSubstrate(
    {
      files: {
        README: "boot\n",
        [nativeProjectTemplate.path]: `${JSON.stringify(statefulRootfsTemplate, null, 2)}\n`,
        ".kabiro/system.json": webSystemJson,
      },
    },
    async ({ f, ca }) => {
      const store = createMockSubstrateStore(f.config.runtime);
      const runtime = makeSubstrateRuntime(f, substrateInstallConfig(f, ca), store.call);
      await expect(runtime.seedWarmBase(f.projectID, f.userID)).rejects.toThrow(
        "stateful sidecar durableDir",
      );
    },
  );

  const parsedBase = JSON.parse(nativeProjectTemplate.content) as {
    containers: Array<{ name: string }>;
    volumes: Array<{ name: string }>;
  };
  const rootfsTemplate = {
    containers: parsedBase.containers.filter((c) => c.name === "work"),
    volumes: parsedBase.volumes.filter((v) => v.name === "source"),
    snapshotConfig: {
      preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS",
      goldenSnapshotMode: "GOLDEN_SNAPSHOT_MODE_DISABLED",
    },
  };
  await withRepoSubstrate(
    {
      files: {
        README: "boot\n",
        [nativeProjectTemplate.path]: `${JSON.stringify(rootfsTemplate, null, 2)}\n`,
        ".kabiro/system.json": webSystemJson,
      },
    },
    async ({ f, ca }) => {
      const sql = f.database.client;
      const store = createMockSubstrateStore(f.config.runtime);
      const config = substrateInstallConfig(f, ca);
      const runtime = makeSubstrateRuntime(f, config, store.call);
      const endpoint = createRuntimeBootstrapEndpoint(
        f.database,
        {
          configured: false,
          read: async () => undefined,
          create: async () => {
            throw new Error("No credentials");
          },
          renew: async () => {},
        },
        secret,
      );

      // 1. User workspace boots cold and pausing NEVER publishes a shared warm tag (prevents cross-user secret/data leaks).
      const first = await runtime.start(f.projectID, f.userID, f.workspaceID);
      if (!first) throw new Error("First workspace missing");
      const firstCreate = store.calls.find((c) => c.method === "CreateActor");
      expect((firstCreate?.input["actor"] as { sourceTag?: unknown })?.sourceTag).toBeUndefined();
      const sock = makeRuntimeSocket({
        kind: "connector",
        attemptID: first.id,
        generation: 1,
      });
      f.hub.open(sock);
      f.hub.message(
        sock,
        JSON.stringify({ type: "hello", channels: [{ name: "source", kind: "source" }] }),
      );
      await runtime.status(first.id, "ready");
      expect((await runtime.pause(first.id))?.state).toBe("paused");
      expect(store.creates.get("Tag") ?? 0).toBe(0);

      // 2. Clean dedicated warm-base seed captures an isolated base snapshot Tag synchronously and deletes the temporary base Actor.
      const seededTag = await runtime.seedWarmBase(f.projectID, f.userID);
      if (!seededTag) throw new Error("Seeded warm base tag missing");
      const [ws1Row] = await sql<{ actorName: string; actorUID: string }[]>`
        SELECT actor_name AS "actorName", actor_uid AS "actorUID" FROM kabiro.workspace WHERE id=${first.id}`;
      const firstActor = store.bucket(f.atespace).get(`Actor:${ws1Row?.actorName}`) as
        | { actorTemplate: { name: string } }
        | undefined;
      const tplName = firstActor?.actorTemplate.name ?? "";
      const tplObj = store.bucket(f.atespace).get(`ActorTemplate:${tplName}`) as
        | { metadata: { uid: string } }
        | undefined;
      const tagName = warmBaseTagName(tplName, tplObj?.metadata.uid);
      expect(seededTag.metadata.name).toBe(tagName);
      expect(store.creates.get("Tag")).toBe(1);
      // Temporary base Actor is deleted after tagging, leaving only workspace actors.
      expect([...store.bucket(f.atespace).keys()].some((k) => k.startsWith("Actor:base-"))).toBe(
        false,
      );
      // Repeated seedWarmBase is idempotent and does not create a second Tag or Actor.
      const actorCreatesBefore = store.creates.get("Actor") ?? 0;
      expect((await runtime.seedWarmBase(f.projectID, f.userID))?.metadata.uid).toBe(
        seededTag.metadata.uid,
      );
      expect([store.creates.get("Tag"), store.creates.get("Actor")]).toEqual([
        1,
        actorCreatesBefore,
      ]);

      // 3. Second workspace in the same project automatically forks from the clean warm base tag.
      const dev2 = await seedDeveloper(sql, f.projectID, f.userID, { name: "Fork Dev" });
      const second = await runtime.start(f.projectID, dev2);
      if (!second) throw new Error("Second workspace missing");
      const secondCreate = store.calls.filter((c) => c.method === "CreateActor").at(-1);
      expect(
        (secondCreate?.input["actor"] as { sourceTag?: { atespace: string; name: string } })
          ?.sourceTag,
      ).toEqual({ atespace: f.atespace, name: tagName });

      const [ws2Row] = await sql<{ actorName: string; actorUID: string }[]>`
        SELECT actor_name AS "actorName", actor_uid AS "actorUID" FROM kabiro.workspace WHERE id=${second.id}`;
      expect(ws2Row?.actorUID).toBeTruthy();
      expect(ws2Row?.actorUID).not.toBe(ws1Row?.actorUID);
      const bootRes = await endpoint(
        new Request("https://kabiro.test/internal/runtime-bootstrap", {
          headers: {
            authorization: `Bearer ${runtimeProjectEntryToken(secret, f.projectID, "work")}`,
            "X-Kabiro-Project-ID": f.projectID,
            "X-Kabiro-Runtime-Actor-UID": ws2Row?.actorUID ?? "",
            "X-Kabiro-Runtime-Container": "work",
          },
        }),
      );
      expect(bootRes.status).toBe(200);
      expect(
        ((await bootRes.json()) as { assignment: { runtimeAttemptId: string } }).assignment
          .runtimeAttemptId,
      ).toBe(second.id);

      // 4. PENDING tag is never deleted and best-effort workspace start falls back cleanly to cold CreateActor.
      const rawTag = store.bucket(f.atespace).get(`Tag:${tagName}`) as {
        status: {
          actorTemplateUid: string;
          snapshot: { durableSnapshot: { state: string } };
        };
      };
      rawTag.status.snapshot.durableSnapshot.state = "SNAPSHOT_STORAGE_STATE_PENDING";
      expect(await runtime.seedWarmBase(f.projectID, f.userID)).toBeNull();
      expect(store.bucket(f.atespace).get(`Tag:${tagName}`)).toBeDefined();
      const dev3 = await seedDeveloper(sql, f.projectID, f.userID, { name: "Cold Fallback Dev" });
      const third = await runtime.start(f.projectID, dev3);
      if (!third) throw new Error("Third workspace missing");
      expect(third.native?.state).toBe("ACTOR_STATE_RUNNING");
      const coldCreate = store.calls.filter((c) => c.method === "CreateActor").at(-1);
      expect((coldCreate?.input["actor"] as { sourceTag?: unknown })?.sourceTag).toBeUndefined();
      rawTag.status.snapshot.durableSnapshot.state = "SNAPSHOT_STORAGE_STATE_COMPLETED";

      // 5. Explicit sourceTag fails loudly on missing/mismatched tag (never silently cold-boots),
      // and unexpected UID tampering on observe/resume still throws "Native current Actor UID binding changed".
      const control = createSubstrateControl(store.call);
      const lifecycle = createSubstrateLifecycle({
        database: f.database,
        hub: f.hub,
        secret,
        installation: config,
        editor: control,
        owner: control,
      });
      await expect(
        control.forkActor(
          { atespace: f.atespace, name: "explicit-bad-fork" },
          {
            metadata: { atespace: f.atespace, name: "explicit-bad-fork" },
            actorTemplate: { atespace: f.atespace, name: tplName },
            sourceTag: { atespace: f.atespace, name: "missing-tag" },
          },
        ),
      ).rejects.toThrow("Tag not found");

      const tampered = store.bucket(f.atespace).get(`Actor:${ws2Row?.actorName}`) as {
        metadata: { uid: string };
      };
      tampered.metadata.uid = uid();
      await expect(lifecycle.get(second.id)).rejects.toThrow(
        "Native current Actor UID binding changed",
      );
      await expect(lifecycle.resume(second.id)).rejects.toThrow(
        "Native current Actor UID binding changed",
      );
    },
  );
}, 60_000);
