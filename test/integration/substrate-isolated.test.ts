import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeIdentity } from "#domain/runtime";
import { parseSystemContract } from "#domain/system-contract";
import {
  createSubstrateControl,
  type NativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { createDeliveryPromotion } from "../../apps/kabiro/src/coding/delivery/promotion";
import { retryDeliveryStep } from "../../apps/kabiro/src/coding/delivery/retry";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import {
  authorizeRuntimeSourceIn,
  substrateStagingOwner,
} from "../../apps/kabiro/src/coding/runtime/substrate";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-config";
import { startLocalForgeGitServer } from "../fixtures/file-git";
import {
  deliveryPromotionJson,
  initGitRepo,
  seedApprovalAndMerge,
  seedDeveloper,
  seedUser,
  seedVerification,
  sha,
  uid,
  withOwnedResource,
  writeFixtureCa,
} from "../fixtures/integration-helpers";
import { nativeProjectTemplate } from "../fixtures/native-project";
import {
  createMockSubstrateStore,
  markHubReady,
  substrateFixture,
  substrateInstallConfig,
  withEnv,
} from "../fixtures/substrate";

type IsolatedFixture = Awaited<ReturnType<typeof isolatedFixture>>;

async function isolatedFixture() {
  const f = await substrateFixture(sha("a"), "ticket");
  const sql = f.database.client;
  const directory = await mkdtemp(join(tmpdir(), "native-isolated-"));
  const repo = join(directory, "repository");
  const ca = await writeFixtureCa(directory, "ca.pem");
  const revision = await initGitRepo(repo, {
    [nativeProjectTemplate.path]: nativeProjectTemplate.content,
    README: "owned Staging source\n",
    ".kabiro/system.json": JSON.stringify({
      version: 1,
      primaryApp: "web",
      apps: [
        { id: "web", label: "Web", command: ["node", "server.mjs"], port: 4300, healthPath: "/" },
      ],
    }),
  });
  const localForge = startLocalForgeGitServer(repo, {
    name: "publication",
    onFileRead: (path, content) => {
      if (path === ".kabiro/system.json") parseSystemContract(content);
    },
  });
  await sql`UPDATE kabiro.project SET repository_url=${localForge.repositoryURL} WHERE id=${f.projectID}`;
  const config: SubstrateInstallationConfiguration = {
    ...substrateInstallConfig(f, ca, "owned-test"),
    provisioner: { ...f.config.connection, tokenFile: "/owned-provisioner" },
    resources: { cpuMilli: 2000, memoryMiB: 4096 },
    workerSelector: {
      "kabiro.runtime/profile": f.config.profile,
      "kabiro.dev/deployment": "owned-isolated",
    },
    egressHosts: ["git.native.test"],
  };
  let lose: string | undefined;
  let resumeFailure: Error | undefined;
  let beforeResumeFailure: ((actor: NativeActor) => void | Promise<void>) | undefined;
  const deletedActors: Array<{ atespace: string; name: string; uid: string; version: string }> = [];
  const store = createMockSubstrateStore(f.config.runtime, {
    deletedActors,
    shouldLose: (m) => {
      if (m !== lose) return undefined;
      lose = undefined;
      return "lost native reply";
    },
    onResume: async (actor, save) => {
      if (!resumeFailure) return undefined;
      await beforeResumeFailure?.(actor);
      save(actor);
      throw resumeFailure;
    },
  });
  const editor: SubstrateCall = async (m, r) => {
    expect(m).not.toMatch(/^CreateAtespace/);
    return store.call(m, r);
  };
  return {
    f,
    sql,
    config,
    revision,
    repositoryURL: localForge.repositoryURL,
    forgeURL: localForge.origin,
    controller: (provisioner = store.call, configuration = config) =>
      createRuntimeController(f.database, f.hub, "owned-native-secret", {
        configuration,
        call: createSubstrateControl(editor),
        provisionerCall: createSubstrateControl(provisioner),
        forge: localForge.forge,
        forgeConfig: localForge.forgeConfig,
      }),
    lose: (m: string) => {
      lose = m;
    },
    failResume: (e?: Error, fn?: (actor: NativeActor) => void | Promise<void>) => {
      resumeFailure = e;
      beforeResumeFailure = fn;
    },
    counts: () => ({
      resumes: store.methods.filter((m) => m === "ResumeActor").length,
      deletes: deletedActors.length,
    }),
    objects(attemptID: string) {
      const v = store.bucket(`proj-${f.projectID.replaceAll("-", "")}`);
      const actorKey = `Actor:runtime-${attemptID.replaceAll("-", "")}`;
      return {
        get: (k: string) => (k === "Actor" ? v.get(actorKey) : v.get(k)),
        set: (k: string, val: Record<string, unknown>) =>
          k === "Actor" ? v.set(actorKey, val) : v.set(k, val),
      };
    },
    async dispose() {
      await localForge.close();
      for (const a of await sql<
        { id: string }[]
      >`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${f.projectID} AND isolated_kind IN ('staging','publication')`)
        f.hub.revoke(a.id);
      await f.dispose();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const withIsolated = <T>(fn: (owned: IsolatedFixture) => Promise<T>) =>
  withOwnedResource(isolatedFixture, fn);
const previewAttemptID = async (o: IsolatedFixture) =>
  (await o.sql`SELECT staging_attempt_id AS id FROM kabiro.project WHERE id=${o.f.projectID}`)[0]?.[
    "id"
  ];

test(
  "Staging capacity refusal, RBAC, config upgrades, generation advance, and Publication isolation",
  () =>
    withIsolated(async (owned) => {
      const { f, sql, revision } = owned;
      const runtime = owned.controller();
      const attempt1 = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
      await expect(runtime.ensureStaging(f.projectID, uid())).rejects.toThrow();

      // Capacity refusal retains Actor until Stop, then advances to generation 2.
      const refusal = new SubstrateRPCError("ResourceExhausted", "capacity exhausted");
      owned.failResume(refusal);
      await expect(runtime.ensureStaging(f.projectID, f.userID)).rejects.toBe(refusal);
      expect(await runtime.get(attempt1)).toMatchObject({
        id: attempt1,
        state: "failed",
        failure: expect.stringContaining("capacity"),
      });
      const actor1 = owned.objects(attempt1).get("Actor") as NativeActor;
      expect(await runtime.ensureStaging(f.projectID, f.userID)).toMatchObject({
        id: attempt1,
        state: "failed",
      });
      expect((await runtime.stop(attempt1))?.state).toBe("stopped");
      owned.failResume(undefined);

      // Lost CreateActor reply recovers idempotently on generation 2.
      const attempt2 = runtimeIdentity(substrateStagingOwner(f.projectID), 2).attemptID;
      owned.lose("CreateActor");
      await expect(runtime.ensureStaging(f.projectID, f.userID)).rejects.toThrow(
        "lost native reply",
      );
      const gen2 = await runtime.ensureStaging(f.projectID, f.userID);
      expect(gen2).toMatchObject({
        id: attempt2,
        revision,
        state: "starting",
        runtimeKind: "staging",
      });
      expect(gen2?.native?.actorUID).not.toBe(actor1.metadata.uid);
      expect(await f.database.db.transaction((tx) => authorizeRuntimeSourceIn(tx, attempt2))).toBe(
        owned.repositoryURL,
      );

      // Config upgrades preserve running actor; resumeForApp enforces project membership.
      owned.config.workloadImage = `registry.test/native@sha256:${"b".repeat(64)}`;
      owned.config.connectorURL = "wss://rotated.kabiro.test/internal/runtime-connect";
      expect((await owned.controller().get(attempt2))?.native?.actorUID).toBe(
        (owned.objects(attempt2).get("Actor") as NativeActor).metadata.uid,
      );
      const otherMemberID = await seedDeveloper(sql, f.projectID, f.userID, {
        name: "member-2",
        role: "product-contributor",
      });
      const nonMemberID = await seedUser(sql, { name: "outsider" });
      const stagingActor = structuredClone(owned.objects(attempt2).get("Actor")) as NativeActor;
      stagingActor.status.state = "ACTOR_STATE_SUSPENDED";
      owned.objects(attempt2).set("Actor", stagingActor);
      await sql`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${attempt2}`;
      await expect(runtime.resumeForApp(attempt2, nonMemberID)).rejects.toThrow();
      expect((await runtime.resumeForApp(attempt2, otherMemberID))?.state).toBe("starting");
      expect((await runtime.stop(attempt2))?.state).toBe("stopped");
      await expect(
        f.database.db.transaction((tx) => authorizeRuntimeSourceIn(tx, attempt2)),
      ).rejects.toThrow();
      expect((await owned.controller().ensureStaging(f.projectID, f.userID))?.id).toBe(
        runtimeIdentity(substrateStagingOwner(f.projectID), 3).attemptID,
      );
      expect(owned.counts().deletes).toBe(2);

      // Publication binds exact Forgejo job, enforces TLS egress, and strips Project environments.
      const publicationID = uid();
      const pubAttempt = runtimeIdentity(publicationID, 1).attemptID;
      const repository = `${owned.forgeURL}/${process.env["KABIRO_FORGEJO_OWNER"]}/publication.git`;
      await withEnv(
        {
          KABIRO_FORGEJO_API_URL: `${owned.forgeURL}/api/v1/`,
          KABIRO_FORGEJO_PUBLIC_URL: "https://git.native.test",
        },
        async () => {
          await sql`UPDATE kabiro.project SET repository_url=${repository} WHERE id=${f.projectID}`;
          await sql`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,state,run_id,runner_uuid,runner_token,job_handle,created_by)
        VALUES(${publicationID},${f.projectID},${uid()},'1.2.3',${revision},'Fixture','running',1,${uid()},'secret-pub-token','pub-job',${f.userID})`;
          const pubCtl = owned.controller();
          await expect(pubCtl.startPublication(publicationID, uid())).rejects.toThrow();
          process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "http://git.native.test";
          await expect(pubCtl.startPublication(publicationID, f.userID)).rejects.toThrow("TLS");
          process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://git.native.test";
          expect(await pubCtl.startPublication(publicationID, f.userID)).toMatchObject({
            id: pubAttempt,
            revision,
            state: "starting",
            runtimeKind: "publication",
          });
          expect(
            (
              await sql`SELECT spec#>>'{environment,environment}' AS environment,(spec#>>'{environment,version}')::float8 AS version,spec#>>'{environment,secretKey}' AS "secretKey" FROM kabiro.runtime_attempt WHERE id=${pubAttempt}`
            )[0],
          ).toEqual({ environment: "development", version: 0, secretKey: null });
          const [provision] =
            await sql`SELECT spec FROM kabiro.runtime_attempt WHERE id=${pubAttempt}`;
          expect(JSON.stringify(provision)).not.toContain("secret-pub-token");
          expect(JSON.stringify(provision)).not.toContain("parentToken");
          expect((await pubCtl.stop(pubAttempt))?.state).toBe("stopped");
          await expect(
            f.database.db.transaction((tx) => authorizeRuntimeSourceIn(tx, pubAttempt)),
          ).rejects.toThrow();
        },
      );
    }),
  60_000,
);

test.each(["unavailable", "stopped", "ready"] as const)(
  "Staging does not infer capacity failure from %s",
  (scenario) =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const attemptID = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
      const failure =
        scenario === "unavailable"
          ? new SubstrateRPCError("Unavailable", "lost reply")
          : new SubstrateRPCError("ResourceExhausted", "capacity");
      owned.failResume(failure, async () => {
        if (scenario === "stopped")
          await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${attemptID}`;
        if (scenario === "ready")
          await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${attemptID}`;
      });
      await expect(owned.controller().ensureStaging(f.projectID, f.userID)).rejects.toBe(failure);
      expect(
        (await sql`SELECT state,failure FROM kabiro.runtime_attempt WHERE id=${attemptID}`)[0],
      ).toEqual({
        state: scenario === "unavailable" ? "starting" : scenario,
        failure: null,
      });
    }),
  60_000,
);

test.each(["unmerged", "passed", "capacity-refused"] as const)(
  "Staging promotion enforces merged state (%s) and retains previous Preview until readiness",
  (scenario) =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const runtime = owned.controller();
      const original = await runtime.ensureStaging(f.projectID, f.userID);
      if (!original) throw new Error("Original Staging missing");
      const [promotionID, reviewID] = [uid(), uid()];
      const verificationID = await seedVerification(sql, f.changeID, owned.revision, f.userID);
      await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,state,result,completed_at)
        VALUES(${reviewID},${verificationID},${f.changeID},${owned.revision},${sha("a")},${f.userID},'passed','{"verdict":"passed"}'::jsonb,now())`;
      await seedApprovalAndMerge(sql, {
        changeID: f.changeID,
        verificationID,
        commitSha: owned.revision,
        baseSha: sha("a"),
        userID: f.userID,
        candidateReviewID: reviewID,
        mergeState: "succeeded",
        changeState: "delivering",
        stagingPromotion: deliveryPromotionJson({
          id: promotionID,
          changeID: f.changeID,
          commitSha: owned.revision,
          userID: f.userID,
          state: "pending",
          previousRuntimeAttemptId: original.id,
        }),
      });

      if (scenario === "unmerged") {
        await sql`UPDATE kabiro.change SET meta = jsonb_set(meta, '{merge,state}', '"failed"'::jsonb) WHERE id=${f.changeID}`;
        await expect(runtime.startStagingReplacement(promotionID, f.userID)).rejects.toThrow(
          "approved exact-commit",
        );
        expect(await previewAttemptID(owned)).toBe(original.id);
        return;
      }
      let retiredBranches = 0;
      const runPromote = () =>
        createDeliveryPromotion(
          f.database,
          runtime,
          { deleteRunner: async () => {} },
          async () => void retiredBranches++,
        )(
          {
            id: f.changeID,
            projectID: f.projectID,
            ticketID: f.ticketID,
            userID: f.userID,
            runtimeAttemptID: null,
          },
          { owner: "owned", name: "staging" },
        );
      if (scenario === "capacity-refused") {
        const failure = new SubstrateRPCError("ResourceExhausted", "capacity");
        owned.failResume(failure);
        await expect(runPromote()).rejects.toBe(failure);
        const replacementID = runtimeIdentity(promotionID, 1).attemptID;
        expect(await runtime.get(replacementID)).toMatchObject({
          state: "failed",
          failure: expect.stringContaining("capacity"),
        });
        await runPromote();
        expect(await previewAttemptID(owned)).toBe(original.id);
        const cmdID = uid();
        expect((await runtime.stop(replacementID))?.state).toBe("stopped");
        owned.failResume(undefined);
        expect(
          await retryDeliveryStep(f.database, f.changeID, f.userID, cmdID, {
            kind: "promotion",
            promotionID,
            defaultHead: async () => owned.revision,
          }),
        ).toBe(true);
        await runPromote();
        expect((await runtime.get(runtimeIdentity(cmdID, 1).attemptID))?.state).toBe("starting");
        return;
      }
      const replacement = await runtime.startStagingReplacement(promotionID, f.userID);
      if (!replacement) throw new Error("Replacement missing");
      await runPromote();
      expect(await previewAttemptID(owned)).toBe(original.id);
      markHubReady(f);
      await runtime.status(replacement.id, "ready");
      await runPromote();
      expect([
        await previewAttemptID(owned),
        (await runtime.get(original.id))?.state,
        retiredBranches,
      ]).toEqual([replacement.id, "stopped", 1]);
    }),
  60_000,
);
