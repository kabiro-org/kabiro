import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runtimeProjectEntryToken } from "#domain/runtime";
import { defaultExecutionPolicy } from "#domain/usage";
import type { WorkspaceSpec } from "#db/schema";
import { createRuntimeBootstrapEndpoint } from "../../apps/kabiro/src/coding/runtime/substrate-bootstrap";
import {
  authorizeRuntimeSourceIn,
  substrateStagingOwner,
} from "../../apps/kabiro/src/coding/runtime/substrate-config";
import { SubstrateRPCError } from "../../apps/kabiro/src/coding/runtime/substrate-control";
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
import { nativeProjectDefinition } from "../fixtures/native-project";
import {
  createMockSubstrateStore,
  makeSubstrateRuntime,
  substrateFixture,
  substrateInstallConfig,
  withEnv,
} from "../fixtures/substrate";

const secret = "owned-native-secret";

test.each(["ACTOR_STATE_SUSPENDED", "ACTOR_STATE_RUNNING"] as const)(
  "retained %s admission checks only inactive-to-active compute",
  (state) =>
    withOwnedResource(
      () => substrateFixture(),
      async (f) => {
        const actor = await f.createdActor();
        actor.status.state = state;
        await f.database
          .client`UPDATE kabiro.workspace SET actor_uid=${actor.metadata.uid} WHERE id=${f.workspaceID}`;
        await f.database
          .client`UPDATE kabiro.project SET execution_policy=${JSON.stringify({ version: 1, policy: { ...defaultExecutionPolicy(), sandboxes: 0 } })}::text::jsonb WHERE id=${f.projectID}`;
        let resumes = 0;
        const runtime = await f.controller(async (method) => {
          if (method === "GetActor") return actor;
          if (method === "ListActors") return { actors: [actor] };
          if (method === "ResumeActor") {
            resumes++;
            actor.status.state = "ACTOR_STATE_RUNNING";
            return actor;
          }
          throw new Error(`Unexpected ${method}`);
        });
        if (state === "ACTOR_STATE_SUSPENDED")
          await expect(runtime.resume(f.workspaceID)).rejects.toThrow("Compute allowance");
        else expect((await runtime.resume(f.workspaceID)).state).toBe("ready");
        expect(resumes).toBe(0);
      },
    ),
  30_000,
);
const webSystemJson = JSON.stringify({
  version: 1,
  runtime: nativeProjectDefinition,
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

test.each([false, true])(
  "Verification saves default-branch-approved companions and rejects PR-only declarations (injected=%s)",
  (injected) =>
    withRepoSubstrate(
      {
        kind: "ticket",
        files: {
          README: "boot\n",
          ".kabiro/system.json": JSON.stringify({
            ...JSON.parse(webSystemJson),
            companionRepos: [{ alias: "lib", projectSlug: "library" }],
          }),
        },
      },
      async ({ f, dir, ca, revision }) => {
        const repo = join(dir, "repository");
        await Bun.$`git -C ${repo} checkout -b companion-pr`.quiet();
        if (injected)
          await writeFile(
            join(repo, ".kabiro/system.json"),
            JSON.stringify({
              ...JSON.parse(webSystemJson),
              companionRepos: [{ alias: "secret", projectSlug: "pr-injected-private-project" }],
            }),
          );
        else await writeFile(join(repo, "README"), "PR change\n");
        await Bun.$`git -C ${repo} add .`.quiet();
        await Bun.$`git -C ${repo} -c user.name=Owned -c user.email=owned@example.invalid commit -m companion-pr`.quiet();
        const prRevision = (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
        expect(prRevision).not.toBe(revision);
        const sql = f.database.client;
        await sql`UPDATE kabiro.ticket SET head_sha=${prRevision} WHERE id=${f.changeID}`;
        const id = await seedVerification(sql, f.changeID, prRevision, f.userID, {
          completed: false,
          runnerUuid: uid(),
          runnerToken: "owned-runner-token",
          runnerJobHandle: "owned-job",
        });
        const store = createMockSubstrateStore(f.config.runtime);
        const runtime = makeSubstrateRuntime(f, substrateInstallConfig(f, ca), store.call);
        if (injected) {
          await expect(runtime.startVerification(id, f.userID)).rejects.toThrow(
            "not approved on the primary Project default branch",
          );
          const rows = await sql`SELECT id FROM kabiro.workspace WHERE id=${id}`;
          expect(rows).toHaveLength(0);
        } else {
          const started = await runtime.startVerification(id, f.userID);
          expect(started?.state).toBe("ready");
          const [saved] = await sql<
            { spec: WorkspaceSpec; owner_user_id: string }[]
          >`SELECT spec, owner_user_id FROM kabiro.workspace WHERE id=${id}`;
          expect(saved?.spec.systemContract?.["companionRepos"]).toEqual([
            { alias: "lib", projectSlug: "library", readOnly: true },
          ]);
          expect(saved?.spec.approvedCompanionProjectSlugs).toEqual(["library"]);
          expect(saved?.owner_user_id).toBe(f.userID);
          await runtime.stop(id);
        }
      },
    ),
  60_000,
);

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
      expect(JSON.parse(JSON.stringify(await runtime.get(started.id))).native).toMatchObject({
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
        config,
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
      expect(res.status, await res.clone().text()).toBe(200);
      const body = (await res.json()) as {
        assignment: {
          runtimeAttemptId: string;
          channels: Array<{ name: string }>;
          processes: Array<{ name: string; env?: Record<string, string> }>;
        };
      };
      expect(body.assignment.runtimeAttemptId).toBe(started.id);
      expect(body.assignment.channels.map((c) => c.name)).toEqual(["app", "agent"]);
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

      // Personal Source RBAC.
      f.hub.sourceConnected = () => true;
      f.hub.request = async () => Response.json({ confirmed: true });
      const source = createWorkspaceSourceController(f.database, f.hub);
      try {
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

      // Suspend -> Resume -> Stop revokes connector authority.
      expect((await runtime.pause(started.id))?.state).toBe("paused");
      expect((await runtime.resumeForApp(started.id, f.userID))?.native?.state).toBe(
        "ACTOR_STATE_RUNNING",
      );
      expect((await runtime.stop(started.id))?.state).toBe("paused");
      expect(f.hub.connected(started.id)).toBe(false);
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
      expect((await runtime.get(attempt1))?.state).toBe("paused");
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
      await sql`UPDATE kabiro.ticket SET pr_number=COALESCE(pr_number,1),merge_sha=${revision},delivered_at=now(),state='done',updated_at=now() WHERE id=${f.changeID}`;
      expect((await runtime.stop(original.id))?.state).toBe("stopped");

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
          await sql`INSERT INTO kabiro.project_release(id,project_id,version,commit_sha,notes,state,run_id,runner_uuid,runner_token,job_handle,created_by)
          VALUES(${pubID},${f.projectID},'1.2.3',${revision},'Fixture','running',1,${uid()},'secret-pub-token','pub-job',${f.userID})`;
          process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://git.native.test";
          const pubAttempt = await runtime.startPublication(pubID, f.userID);
          expect(pubAttempt?.runtimeKind).toBe("publication");
          const [pubWs] = await sql<
            { spec: unknown }[]
          >`SELECT spec FROM kabiro.workspace WHERE id=${pubID}`;
          expect(JSON.stringify(pubWs?.spec ?? {})).not.toContain("secret-pub-token");
          expect((await runtime.stop(pubAttempt?.id ?? ""))?.state).toBe("stopped");

          await sql`DELETE FROM kabiro.verification WHERE ticket_id=${f.changeID}`;
          await sql`UPDATE kabiro.ticket SET head_sha=${revision} WHERE id=${f.changeID}`;
          await sql`INSERT INTO kabiro.verification(id,ticket_id,commit_sha,action_run_id,created_by,runner_uuid,runner_token,runner_job_handle)
          VALUES(${verID},${f.changeID},${revision},1,${f.userID},${uid()},'secret-ver-token','ver-job')`;
          const verAttempt = await runtime.startVerification(verID, f.userID);
          expect(verAttempt?.state).toBe("ready");
          const [verWs1] = await sql<
            { actor_name: string; spec: unknown }[]
          >`SELECT actor_name, spec FROM kabiro.workspace WHERE id=${verID}`;
          const verActorsBefore = store.creates.get("Actor") ?? 0;
          await runtime.startVerification(verID, f.userID);
          const [verWs2] = await sql<
            { actor_name: string }[]
          >`SELECT actor_name FROM kabiro.workspace WHERE id=${verID}`;
          expect([verWs2?.actor_name, store.creates.get("Actor") ?? 0]).toEqual([
            verWs1?.actor_name,
            verActorsBefore,
          ]);
          expect(JSON.stringify(verWs1?.spec ?? {})).not.toContain("secret-ver-token");
          expect((await runtime.stop(verAttempt?.id ?? ""))?.state).toBe("stopped");
          for (const auxiliary of [
            { id: pubID, start: () => runtime.startPublication(pubID, f.userID) },
            { id: verID, start: () => runtime.startVerification(verID, f.userID) },
          ]) {
            expect((await auxiliary.start())?.state).toBe("ready");
            expect((await runtime.stop(auxiliary.id))?.state).toBe("stopped");
          }
        },
      );
    }),
  60_000,
);

test.each(["ACTOR_STATE_CRASHED", "ACTOR_STATE_FAILED", "missing"])(
  "Staging Retry re-provisions %s compute",
  (state) =>
    withRepoSubstrate({}, async ({ f, ca }) => {
      const store = createMockSubstrateStore(f.config.runtime);
      const runtime = makeSubstrateRuntime(f, substrateInstallConfig(f, ca), store.call);
      const first = await runtime.ensureStaging(f.projectID, f.userID);
      const [row] = await f.database.client<
        { atespace: string; actor_name: string }[]
      >`SELECT atespace,actor_name FROM kabiro.workspace WHERE id=${first.id}`;
      if (!row) throw new Error("Staging Workspace missing");
      const bucket = store.spaces.get(row.atespace);
      const key = `Actor:${row.actor_name}`;
      const actor = bucket?.get(key);
      if (!actor) throw new Error("Staging Actor missing");
      if (state === "missing") bucket?.delete(key);
      else Object.assign(actor, { status: { state } });
      const creates = store.creates.get("Actor") ?? 0;
      const retried = await runtime.ensureStaging(f.projectID, f.userID);
      expect(retried.state).toBe("ready");
      expect(retried.native?.actorUID).not.toBe(first.native?.actorUID);
      expect(store.creates.get("Actor")).toBe(creates + 1);
      expect(bucket?.has(key)).toBe(false);
    }),
  60_000,
);

test.each(["same", "new", "unspecified"])(
  "Staging refresh honors %s revision requests",
  (requested) =>
    withRepoSubstrate({}, async ({ f, ca, dir, revision }) => {
      const store = createMockSubstrateStore(f.config.runtime);
      const runtime = makeSubstrateRuntime(f, substrateInstallConfig(f, ca), store.call);
      const first = await runtime.ensureStaging(f.projectID, f.userID, { revision });
      const next = await initGitRepo(join(dir, "repository"), { README: "new staging revision\n" });
      expect(next).not.toBe(revision);
      const refreshed = await runtime.ensureStaging(
        f.projectID,
        f.userID,
        requested === "unspecified"
          ? undefined
          : { revision: requested === "new" ? next : revision },
      );
      expect(refreshed.revision).toBe(requested === "new" ? next : revision);
      expect(refreshed.native?.actorUID === first.native?.actorUID).toBe(requested !== "new");
    }),
  60_000,
);

test(
  "Compute pause/suspend guard blocks on durable ticket admission without in-memory runs, and runtime.list batches compute reads",
  () =>
    withRepoSubstrate({ kind: "ticket" }, async ({ f, ca }) => {
      const store = createMockSubstrateStore(f.config.runtime);
      const runtime = makeSubstrateRuntime(f, substrateInstallConfig(f, ca), store.call);
      const started = await runtime.startWorkspace(f.userID, { workspaceID: f.workspaceID });
      if (!started) throw new Error("Attempt missing");
      await f.database
        .client`UPDATE kabiro.ticket SET coding_admission = ${JSON.stringify({ id: uid(), commandId: uid(), kind: "build", userId: f.userID, modelId: "model", skillRevisionIds: [] })}::jsonb WHERE id = ${f.changeID}`;
      await expect(runtime.pause(started.id)).rejects.toThrow("Confirm the current Coding input");
      const getCallsBefore = store.methods.filter((m) => m === "GetActor").length;
      const listed = await runtime.list(f.projectID, f.userID);
      expect(listed.some((item) => item.id === started.id && item.state === "ready")).toBe(true);
      expect(store.methods.filter((m) => m === "ListActors")).toHaveLength(1);
      expect(store.methods.filter((m) => m === "GetActor")).toHaveLength(getCallsBefore);
    }),
  60_000,
);

test(
  "Workspace starts cleanly with default runtime-host image when repository has no .kabiro/system.json",
  () =>
    withRepoSubstrate({ files: { "README.md": "# Bare imported repo\n" } }, async ({ f, ca }) => {
      const store = createMockSubstrateStore(f.config.runtime);
      const config = substrateInstallConfig(f, ca);
      const runtime = makeSubstrateRuntime(f, config, store.call);
      const started = await runtime.start(f.projectID, f.userID, f.workspaceID);
      if (!started) throw new Error("Attempt missing");
      expect(JSON.parse(JSON.stringify(await runtime.get(started.id))).native).toMatchObject({
        engine: "substrate",
        state: "ACTOR_STATE_RUNNING",
      });
      const [row] = await f.database.client<
        {
          spec: {
            systemContract: { runtime: { containers: Array<{ name: string; image: string }> } };
          };
        }[]
      >`SELECT spec FROM kabiro.workspace WHERE id=${started.id}`;
      expect(row?.spec.systemContract.runtime.containers).toEqual([
        expect.objectContaining({ name: "work", image: config.workloadImage }),
      ]);
      expect((await runtime.stop(started.id))?.state).toBe("paused");
    }),
  60_000,
);
