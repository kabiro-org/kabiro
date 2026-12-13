import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashConnectorToken, runtimeConnectorTokens, runtimeIdentity } from "#domain/runtime";
import { parseSystemContract } from "#domain/system-contract";
import { defaultExecutionPolicy } from "#domain/usage";
import {
  type NativeActor,
  nativeActor,
  nativeSnapshot,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import {
  createDeliveryPromotion,
  retryPromotion,
} from "../../apps/kabiro/src/coding/delivery/promotion";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import {
  readRepositoryFileAtRevision,
  removeRuntimeRepository,
} from "../../apps/kabiro/src/coding/runtime/git-http";
import {
  authorizeRuntimeSourceIn,
  substrateIsolatedGrantIn,
  substrateIsolatedPrincipalIn,
  substrateStagingOwner,
} from "../../apps/kabiro/src/coding/runtime/substrate-authority";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { createUsagePolicy } from "../../apps/kabiro/src/platform/usage/policy";
import { envForgejoClient } from "../fixtures/forge";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { createMockSubstrateStore, substrateFixture, withEnv } from "../fixtures/substrate";

type IsolatedFixture = Awaited<ReturnType<typeof isolatedFixture>>;

const uid = () => crypto.randomUUID();

async function isolatedFixture() {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const directory = await mkdtemp(join(tmpdir(), "native-isolated-"));
  const repo = join(directory, "repository");
  const ca = join(directory, "ca.pem");
  await writeFile(ca, "-----BEGIN CERTIFICATE-----\nowned-test\n-----END CERTIFICATE-----\n");
  await Bun.$`git init -b main ${repo}`.quiet();
  await mkdir(join(repo, ".kabiro"));
  await writeFile(join(repo, nativeProjectTemplate.path), nativeProjectTemplate.content);
  await writeFile(join(repo, "README"), "owned Staging source\n");
  await writeFile(
    join(repo, ".kabiro/system.json"),
    JSON.stringify({
      version: 1,
      primaryApp: "web",
      apps: [
        { id: "web", label: "Web", command: ["node", "server.mjs"], port: 4300, healthPath: "/" },
      ],
    }),
  );
  await Bun.$`git -C ${repo} add .`.quiet();
  await Bun.$`git -C ${repo} -c user.name=Owned -c user.email=owned@example.invalid commit -m initial`.quiet();
  const revision = (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
  const forge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname.slice(
        `/api/v1/repos/${process.env["KABIRO_FORGEJO_OWNER"]}/publication/contents/`.length,
      );
      const ref = url.searchParams.get("ref") ?? "";
      const content = await readRepositoryFileAtRevision(`file://${repo}`, ref, path);
      if (path === ".kabiro/system.json") parseSystemContract(content);
      return Response.json({
        content: Buffer.from(content).toString("base64"),
        encoding: "base64",
        sha: createHash("sha256").update(content).digest("hex"),
      });
    },
  });
  await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
  const config: SubstrateInstallationConfiguration = {
    deployment: "owned-test",
    database: f.config.database,
    connection: f.config.connection,
    provisioner: { ...f.config.connection, tokenFile: "/owned-provisioner" },
    editorPrincipal: "user:system:serviceaccount:owned:kabiro-control",
    connectorURL: f.config.connectorURL,
    kabiroCAFile: ca,
    workloadImage: `registry.test/native@sha256:${"a".repeat(64)}`,
    resources: { cpuMilli: 2000, memoryMiB: 4096 },
    profile: f.config.profile,
    runtime: f.config.runtime,
    workerSelector: {
      "kabiro.runtime/profile": f.config.profile,
      "kabiro.dev/deployment": "owned-isolated",
    },
    egressHosts: ["git.native.test"],
  };
  let lose: string | undefined;
  let resumeFailure: Error | undefined;
  let beforeResumeFailure: ((actor: NativeActor) => void | Promise<void>) | undefined;
  let pauseResume: { entered: () => void; released: Promise<void> } | undefined;
  const deletedActors: Array<{ atespace: string; name: string; uid: string; version: string }> = [];
  const store = createMockSubstrateStore(f.config.runtime, {
    deletedActors,
    shouldLose: (method) => {
      if (method !== lose) return undefined;
      lose = undefined;
      return "lost native reply";
    },
    onResume: async (actor, save) => {
      if (resumeFailure) {
        await beforeResumeFailure?.(actor);
        save(actor);
        throw resumeFailure;
      }
      if (pauseResume) {
        actor.metadata.version = String(Number(actor.metadata.version) + 1);
        actor.status = {
          state: "ACTOR_STATE_RESUMING",
          workerAssignment: { sandboxRuntime: f.config.runtime },
        };
        save(actor);
        pauseResume.entered();
        await pauseResume.released;
        pauseResume = undefined;
        actor.status = {
          state: "ACTOR_STATE_RUNNING",
          workerAssignment: { sandboxRuntime: f.config.runtime },
        };
        save(actor);
        return actor;
      }
      return undefined;
    },
  });
  const call: SubstrateCall = store.call;
  const editor: SubstrateCall = async (m, r) => {
    expect(m).not.toMatch(/^CreateAtespace/);
    return call(m, r);
  };
  return {
    f,
    sql,
    config,
    revision,
    repo,
    forgeURL: forge.url.origin,
    creates: store.creates,
    controller: (provisioner = call, configuration = config) =>
      createRuntimeController(f.database, f.hub, "owned-native-secret", {
        configuration,
        call: editor,
        provisionerCall: provisioner,
        forge: envForgejoClient(),
      }),
    lose: (m: string) => {
      lose = m;
    },
    failResume: (e: Error, fn?: (actor: NativeActor) => void | Promise<void>) => {
      resumeFailure = e;
      beforeResumeFailure = fn;
    },
    allowResume: () => {
      resumeFailure = undefined;
      beforeResumeFailure = undefined;
    },
    counts: () => ({
      resumes: store.methods.filter((m) => m === "ResumeActor").length,
      deletes: deletedActors.length,
    }),
    holdResume() {
      const [reached, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      pauseResume = { entered: () => reached.resolve(), released: released.promise };
      return { reached: reached.promise, release: () => released.resolve() };
    },
    objects(attemptID: string) {
      const v = store.bucket(`proj-${f.projectID.replaceAll("-", "")}`);
      const actorKey = `Actor:runtime-${attemptID.replaceAll("-", "")}`;
      return {
        get: (k: string) => (k === "Actor" ? v.get(actorKey) : v.get(k)),
        set: (k: string, val: Record<string, unknown>) =>
          k === "Actor" ? v.set(actorKey, val) : v.set(k, val),
      };
    },
    markReady() {
      f.hub.ready = () => true;
      f.hub.appChannels = () => ["app"];
      f.hub.processes = () => [{ name: "app", state: "running", output: "" }];
    },
    async dispose() {
      await forge.stop(true);
      const attempts = await sql<
        { id: string }[]
      >`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${f.projectID} AND isolated_kind IN ('staging','publication')`;
      for (const a of attempts) {
        f.hub.revoke(a.id);
        await removeRuntimeRepository(a.id);
      }
      await f.dispose();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const withIsolated = <T>(fn: (owned: IsolatedFixture) => Promise<T>) =>
  withOwnedResource(isolatedFixture, fn);

const previewAttemptID = async (o: IsolatedFixture) =>
  (
    await o.sql`SELECT (staging_preview->>'runtimeAttemptId')::uuid AS id FROM kabiro.project WHERE id=${o.f.projectID}`
  )[0]?.["id"];

const parentConnectReq = (attemptID: string, actorUID: string) =>
  new Request("https://kabiro.test/internal/runtime-connect", {
    headers: {
      authorization: `Bearer ${runtimeConnectorTokens("owned-native-secret", attemptID, 1).parent}`,
      "x-kabiro-runtime-attempt": attemptID,
      "x-kabiro-runtime-generation": "1",
      "x-kabiro-connector-role": "parent",
      "x-kabiro-runtime-actor-uid": actorUID,
    },
  });

async function seedStagingPromotion(
  owned: IsolatedFixture,
  opts: {
    previousAttemptID: string;
    commitSha: string;
    baseSha: string;
    prNumber?: number;
    reviewState?: "missing" | "pending" | "passed";
  },
) {
  const { f, sql } = owned;
  const reviewState = opts.reviewState ?? "passed";
  const pr = opts.prNumber ?? 1;
  const [promotionID, verificationID, approvalID, reviewID] = [uid(), uid(), uid(), uid()];
  await sql`UPDATE kabiro.change SET state='delivering' WHERE id=${f.changeID}`;
  await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,state,action_run_id,created_by,completed_at)
    VALUES(${verificationID},${f.changeID},${opts.commitSha},${pr},'succeeded',${pr},${f.userID},now())`;
  if (reviewState !== "missing")
    await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,state,result,completed_at)
      VALUES(${reviewID},${verificationID},${f.changeID},${opts.commitSha},${opts.baseSha},${f.userID},${reviewState},${reviewState === "passed" ? '{"verdict":"passed"}' : null}::jsonb,CASE WHEN ${reviewState === "passed"} THEN now() ELSE NULL END)`;
  const now = new Date().toISOString();
  await sql`UPDATE kabiro.change SET
    delivery_approvals = delivery_approvals || ${JSON.stringify([{ id: approvalID, verificationId: verificationID, commitSha: opts.commitSha, approvedBy: f.userID, approvedAt: now, candidateReviewId: reviewState === "missing" ? null : reviewID }])}::jsonb,
    meta = meta || jsonb_build_object('merge',jsonb_build_object('id',${uid()}::text,'state','succeeded','approvalId',${approvalID}::text,'commitSha',${opts.commitSha}::text,'baseSha',${opts.baseSha}::text,'pullRequestNumber',${pr},'mergeSha',${opts.commitSha}::text,'error',NULL::text,'createdBy',${f.userID}::text,'createdAt',now()::text,'updatedAt',now()::text,'completedAt',now()::text)),
    staging_promotions = staging_promotions || ${JSON.stringify([{ id: promotionID, ordinal: 1, commitSha: opts.commitSha, previousRuntimeAttemptId: opts.previousAttemptID, replacementRuntimeAttemptId: null, supersedesId: null, retryCommandId: null, state: "pending", lastError: null, activeKey: `delivery.promotion:${f.projectID}`, idempotencyKey: `delivery.promotion:${f.changeID}:1`, createdBy: f.userID, requestedAt: now, updatedAt: now, completedAt: null }])}::jsonb
    WHERE id=${f.changeID}`;
  return promotionID;
}

function makePromotionHarness(
  owned: IsolatedFixture,
  runtime: ReturnType<IsolatedFixture["controller"]>,
) {
  let retiredBranches = 0;
  const promote = createDeliveryPromotion(
    owned.f.database,
    runtime,
    { deleteRunner: async () => {} },
    async () => {
      retiredBranches++;
    },
  );
  const change = {
    id: owned.f.changeID,
    projectID: owned.f.projectID,
    ticketID: owned.f.ticketID,
    userID: owned.f.userID,
    runtimeAttemptID: null,
  };
  return {
    run: () => promote(change, { owner: "owned", name: "staging" }),
    retiredBranches: () => retiredBranches,
  };
}

test(
  "Staging capacity refusal projects failure, retains Actor until Stop, and starts generation 2 cleanly",
  () =>
    withIsolated(async (owned) => {
      const runtime = owned.controller();
      const attemptID = runtimeIdentity(substrateStagingOwner(owned.f.projectID), 1).attemptID;
      const refusal = new SubstrateRPCError("ResourceExhausted", "capacity exhausted");
      owned.failResume(refusal);
      await expect(runtime.ensureStaging(owned.f.projectID, owned.f.userID)).rejects.toBe(refusal);
      expect(await runtime.get(attemptID)).toMatchObject({
        id: attemptID,
        state: "failed",
        failure: expect.stringContaining("capacity"),
      });
      const actor = nativeActor.parse(owned.objects(attemptID).get("Actor"));
      expect(await runtime.ensureStaging(owned.f.projectID, owned.f.userID)).toMatchObject({
        id: attemptID,
        state: "failed",
      });
      expect((await runtime.stop(attemptID))?.state).toBe("stopped");
      owned.allowResume();
      const successor = await runtime.ensureStaging(owned.f.projectID, owned.f.userID);
      expect(successor).toMatchObject({
        id: runtimeIdentity(substrateStagingOwner(owned.f.projectID), 2).attemptID,
        state: "starting",
      });
      expect(successor?.native?.actorUID).not.toBe(actor.metadata.uid);
      expect(owned.counts()).toEqual({ resumes: 2, deletes: 1 });
    }),
  60_000,
);

test.each([
  "unavailable",
  "foreign Actor",
  "advanced version",
  "worker assignment",
  "revoked Project authority",
  "Stop intent",
  "ready",
] as const)(
  "Staging does not infer capacity failure from %s",
  (scenario) =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const attemptID = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
      const failure =
        scenario === "unavailable"
          ? new SubstrateRPCError("Unavailable", "lost reply")
          : new SubstrateRPCError("ResourceExhausted", "capacity");
      owned.failResume(failure, async (actor) => {
        if (scenario === "foreign Actor") actor.metadata.uid = uid();
        if (scenario === "advanced version") actor.metadata.version = "2";
        if (scenario === "worker assignment")
          actor.status.workerAssignment = { sandboxRuntime: f.config.runtime };
        if (scenario === "revoked Project authority")
          await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        if (scenario === "Stop intent")
          await sql`UPDATE kabiro.runtime_attempt SET state='stopping' WHERE id=${attemptID}`;
        if (scenario === "ready")
          await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${attemptID}`;
      });
      await expect(owned.controller().ensureStaging(f.projectID, f.userID)).rejects.toBe(failure);
      const expected =
        scenario === "Stop intent" ? "stopping" : scenario === "ready" ? "ready" : "starting";
      expect(
        (await sql`SELECT state,failure FROM kabiro.runtime_attempt WHERE id=${attemptID}`)[0],
      ).toEqual({ state: expected, failure: null });
    }),
  60_000,
);

test.each([
  "admitted",
  "foreign Actor UID",
  "revoked Project authority",
  "new Stop intent",
  "unrecorded checkpoint",
] as const)(
  "cold Parent handshake during held Resume: %s",
  (scenario) =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const runtime = owned.controller();
      const held = owned.holdResume();
      const attemptID = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
      const started = runtime.ensureStaging(f.projectID, f.userID);
      let originalActor: NativeActor | undefined;
      let authorization: Promise<boolean> | undefined;
      try {
        await held.reached;
        originalActor = nativeActor.parse(owned.objects(attemptID).get("Actor"));
        const request = parentConnectReq(attemptID, originalActor.metadata.uid);
        expect(f.hub.authorize(request, hashConnectorToken)).not.toBeNull();
        const actor = structuredClone(originalActor);
        if (scenario === "foreign Actor UID") {
          actor.metadata.uid = uid();
          owned.objects(attemptID).set("Actor", actor);
        } else if (scenario === "revoked Project authority") {
          await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        } else if (scenario === "new Stop intent") {
          await sql`UPDATE kabiro.runtime_attempt SET state='stopping' WHERE id=${attemptID}`;
        } else if (scenario === "unrecorded checkpoint") {
          const uuid = uid();
          const [row] =
            await sql`SELECT meta#>>'{bindingIntent,templateUID}' AS uid FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
          const checkpoint = nativeSnapshot.parse({
            uuid,
            generation: 1,
            owner: "SNAPSHOT_OWNER_ACTOR",
            fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
            actorTemplateUid: row?.["uid"],
            sandboxRuntime: f.config.runtime,
            durableSnapshot: {
              state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
              object: {
                snapshotUri: `s3://owned/atespaces/${actor.metadata.atespace}/actors/${actor.metadata.uid}/snapshots/${uuid}`,
              },
            },
          });
          actor.metadata.version = String(BigInt(actor.metadata.version) + 1n);
          actor.status.lastAssignedGeneration = 1;
          actor.status.snapshots = [checkpoint];
          owned.objects(attemptID).set("Actor", actor);
        }
        authorization = runtime.authorizeConnector(request);
        expect(
          await Promise.race([authorization, Bun.sleep(300).then(() => "blocked" as const)]),
        ).toBe(scenario === "admitted");
      } finally {
        if (originalActor) owned.objects(attemptID).set("Actor", originalActor);
        held.release();
        await Promise.all([started, authorization]);
      }
    }),
  60_000,
);

test(
  "Staging enforces RBAC, survives workloadImage/connectorURL upgrades, and advances generation after Stop",
  () =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const runtime = owned.controller();
      const attemptID = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
      await expect(runtime.ensureStaging(f.projectID, uid())).rejects.toThrow();
      owned.lose("CreateActor");
      await expect(runtime.ensureStaging(f.projectID, f.userID)).rejects.toThrow(
        "lost native reply",
      );
      expect(await runtime.ensureStaging(f.projectID, f.userID)).toMatchObject({
        id: attemptID,
        revision: owned.revision,
        state: "starting",
        runtimeKind: "staging",
      });
      expect(await sql.begin((tx) => authorizeRuntimeSourceIn(f.database, tx, attemptID))).toBe(
        `file://${owned.repo}`,
      );
      await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
      await expect(
        sql.begin((tx) => authorizeRuntimeSourceIn(f.database, tx, attemptID)),
      ).rejects.toThrow();
      await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${f.userID},'developer',${f.userID})`;
      owned.config.workloadImage = `registry.test/native@sha256:${"b".repeat(64)}`;
      owned.config.connectorURL = "wss://rotated.kabiro.test/internal/runtime-connect";
      expect((await owned.controller().get(attemptID))?.native?.actorUID).toBe(
        nativeActor.parse(owned.objects(attemptID).get("Actor")).metadata.uid,
      );
      const [otherMemberID, nonMemberID] = [uid(), uid()];
      await sql`INSERT INTO auth."user"(id,name,email,email_verified)
        VALUES(${otherMemberID},'member-2',${`${otherMemberID}@isolated.test`},true),
              (${nonMemberID},'outsider',${`${nonMemberID}@isolated.test`},true)`;
      await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
        VALUES(${f.projectID},${otherMemberID},'product-contributor',${f.userID})`;
      const stagingActor = nativeActor.parse(owned.objects(attemptID).get("Actor"));
      stagingActor.status.state = "ACTOR_STATE_SUSPENDED";
      owned.objects(attemptID).set("Actor", stagingActor);
      await sql`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${attemptID}`;
      await expect(runtime.resumeForApp(attemptID, nonMemberID)).rejects.toThrow();
      expect((await runtime.resumeForApp(attemptID, otherMemberID))?.state).toBe("starting");
      expect((await runtime.stop(attemptID))?.state).toBe("stopped");
      await expect(sql.begin((tx) => substrateIsolatedPrincipalIn(tx, attemptID))).rejects.toThrow(
        "isolated execution principal is unavailable",
      );
      expect((await owned.controller().ensureStaging(f.projectID, f.userID))?.id).toBe(
        runtimeIdentity(substrateStagingOwner(f.projectID), 2).attemptID,
      );
      expect(owned.counts().deletes).toBe(1);
    }),
  60_000,
);

test(
  "Publication binds exact Forgejo job, enforces TLS egress, and strips Project environments",
  () =>
    withIsolated(async (owned) => {
      const { f, sql, revision } = owned;
      const [publicationID, releaseID] = [uid(), uid()];
      const attemptID = runtimeIdentity(publicationID, 1).attemptID;
      const repository = `${owned.forgeURL}/${process.env["KABIRO_FORGEJO_OWNER"]}/publication.git`;
      await withEnv(
        {
          KABIRO_FORGEJO_API_URL: `${owned.forgeURL}/api/v1/`,
          KABIRO_FORGEJO_PUBLIC_URL: "https://git.native.test",
        },
        async () => {
          await sql`UPDATE kabiro.project SET repository_url=${repository} WHERE id=${f.projectID}`;
          await sql`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,state,attempt,created_by)
            VALUES(${releaseID},${f.projectID},${uid()},'1.2.3',${revision},'Fixture','running',
              ${JSON.stringify({ id: publicationID, releaseId: releaseID, commandId: uid(), ordinal: 1, state: "running", dispatchIntendedAt: new Date().toISOString(), runId: 1, runnerId: null, runnerUuid: uid(), runnerToken: "secret-pub-token", jobHandle: "pub-job", runtimeAttemptId: null, cleanedAt: null, completedAt: null, updatedAt: new Date().toISOString() })}::jsonb,${f.userID})`;
          const runtime = owned.controller();
          await expect(runtime.startPublication(publicationID, uid())).rejects.toThrow();
          process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "http://git.native.test";
          await expect(runtime.startPublication(publicationID, f.userID)).rejects.toThrow("TLS");
          process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://git.native.test";
          expect(await runtime.startPublication(publicationID, f.userID)).toMatchObject({
            id: attemptID,
            revision,
            state: "starting",
            runtimeKind: "publication",
          });
          expect(
            (
              await sql`SELECT meta#>>'{environmentIntent,environment}' AS environment,(meta#>>'{environmentIntent,version}')::float8 AS version,meta#>>'{environmentIntent,secretKey}' AS "secretKey" FROM kabiro.runtime_attempt WHERE id=${attemptID}`
            )[0],
          ).toEqual({ environment: "development", version: 0, secretKey: null });
          const [provision] =
            await sql`SELECT provision_intent AS intent FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
          expect(JSON.stringify(provision)).not.toContain("secret-pub-token");
          expect(JSON.stringify(provision)).not.toContain("parentToken");
          await sql`UPDATE kabiro.project_release SET attempt = attempt || '{"state":"succeeded"}'::jsonb WHERE attempt->>'id'=${publicationID}`;
          await expect(
            sql.begin((tx) => authorizeRuntimeSourceIn(f.database, tx, attemptID)),
          ).rejects.toThrow();
          expect((await runtime.stop(attemptID))?.state).toBe("stopped");
        },
      );
    }),
  60_000,
);

test.each(["missing", "pending", "passed", "capacity-refused"] as const)(
  "Staging promotion enforces independent review (%s) and retains previous Preview until readiness",
  (scenario) =>
    withIsolated(async (owned) => {
      const { f } = owned;
      const reviewState = scenario === "capacity-refused" ? "passed" : scenario;
      const runtime = owned.controller();
      const original = await runtime.ensureStaging(f.projectID, f.userID);
      if (!original) throw new Error("Original Staging missing");
      const promotionID = await seedStagingPromotion(owned, {
        previousAttemptID: original.id,
        commitSha: owned.revision,
        baseSha: "a".repeat(40),
        reviewState,
      });
      if (reviewState !== "passed") {
        await expect(runtime.startStagingReplacement(promotionID, f.userID)).rejects.toThrow(
          "approved exact-commit",
        );
        expect(await previewAttemptID(owned)).toBe(original.id);
        return;
      }
      const promote = makePromotionHarness(owned, runtime);
      if (scenario === "capacity-refused") {
        const failure = new SubstrateRPCError("ResourceExhausted", "capacity");
        owned.failResume(failure);
        await expect(promote.run()).rejects.toBe(failure);
        const replacementID = runtimeIdentity(promotionID, 1).attemptID;
        expect(await runtime.get(replacementID)).toMatchObject({
          state: "failed",
          failure: expect.stringContaining("capacity"),
        });
        await promote.run();
        expect(await previewAttemptID(owned)).toBe(original.id);
        const cmdID = uid();
        const retry = () =>
          retryPromotion(
            f.database,
            f.changeID,
            f.userID,
            cmdID,
            promotionID,
            async () => owned.revision,
          );
        await expect(retry()).rejects.toThrow("cleanup are confirmed");
        expect((await runtime.stop(replacementID))?.state).toBe("stopped");
        owned.allowResume();
        expect(await retry()).toBe(true);
        await promote.run();
        expect((await runtime.get(runtimeIdentity(cmdID, 1).attemptID))?.state).toBe("starting");
        return;
      }
      const replacement = await runtime.startStagingReplacement(promotionID, f.userID);
      if (!replacement) throw new Error("Replacement missing");
      await promote.run();
      expect(await previewAttemptID(owned)).toBe(original.id);
      owned.markReady();
      await runtime.status(replacement.id, "ready");
      await promote.run();
      expect(await previewAttemptID(owned)).toBe(replacement.id);
      expect((await runtime.get(original.id))?.state).toBe("stopped");
      expect(promote.retiredBranches()).toBe(1);
    }),
  60_000,
);

test.each<[string, boolean]>([
  ["warm-ready-sync-deliver", true],
  ["warm-paused", true],
  ["cold-template-changed", false],
  ["cold-env-changed", false],
  ["cold-tier-changed", false],
  ["cold-egress-changed", false],
  ["cold-image-changed", false],
  ["cold-selector-changed", false],
  ["cold-disconnected", false],
  ["cold-reload-rollback-ok", false],
  ["cold-reload-rollback-failed", false],
])(
  "Staging promotion warm in-place update vs rollback & automatic cold fallback: %s",
  (scenario, expectWarm) =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const runtime = owned.controller();
      const original = await runtime.ensureStaging(f.projectID, f.userID);
      if (!original) throw new Error("Original Staging missing");

      owned.markReady();
      await runtime.status(original.id, "ready");
      expect((await runtime.get(original.id))?.state).toBe("ready");

      await writeFile(join(owned.repo, "README"), `updated for ${scenario}\n`);
      if (scenario === "cold-template-changed")
        await writeFile(
          join(owned.repo, nativeProjectTemplate.path),
          `${nativeProjectTemplate.content}\n`,
        );
      await Bun.$`git -C ${owned.repo} add .`.quiet();
      await Bun.$`git -C ${owned.repo} -c user.name=Owned -c user.email=owned@example.invalid commit -m ${scenario}`.quiet();
      const newRevision = (await Bun.$`git -C ${owned.repo} rev-parse HEAD`.text()).trim();

      if (scenario === "cold-env-changed")
        await sql`UPDATE kabiro.project SET environments = jsonb_set(environments, '{main-preview}', '{"version":1,"secretKey":"k1"}'::jsonb, true) WHERE id=${f.projectID}`;
      if (scenario === "cold-tier-changed" || scenario === "cold-egress-changed") {
        await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${f.userID}`;
        await createUsagePolicy(f.database).set(f.userID, f.projectID, {
          commandID: uid(),
          version: 0,
          policy: {
            ...defaultExecutionPolicy(),
            ...(scenario === "cold-tier-changed"
              ? { computeTier: "medium" as const }
              : { egressHosts: ["api.drifted.example"] }),
          },
        });
      }
      let activeRuntime = runtime;
      if (scenario === "cold-image-changed")
        activeRuntime = owned.controller(undefined, {
          ...owned.config,
          workloadImage: `registry.test/native@sha256:${"c".repeat(64)}`,
        });
      if (scenario === "cold-selector-changed")
        activeRuntime = owned.controller(undefined, {
          ...owned.config,
          workerSelector: { ...owned.config.workerSelector, "kabiro.dev/pool": "drifted" },
        });
      if (scenario === "warm-paused") {
        const actor = nativeActor.parse(owned.objects(original.id).get("Actor"));
        actor.status.state = "ACTOR_STATE_SUSPENDED";
        owned.objects(original.id).set("Actor", actor);
        await sql`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${original.id}`;
      }

      const promotionID = await seedStagingPromotion(owned, {
        previousAttemptID: original.id,
        commitSha: newRevision,
        baseSha: owned.revision,
        prNumber: 2,
      });

      const parentOps: Array<Record<string, unknown>> = [];
      const childOps: Array<Record<string, unknown>> = [];
      const childTimeouts: Array<number | undefined> = [];
      const isConnected = scenario !== "cold-disconnected";
      f.hub.connected = (id) => id === original.id && isConnected;
      f.hub.parentConnected = (id) => id === original.id && isConnected;
      f.hub.parentOperation = async (id, op) => {
        parentOps.push({ id, ...op });
        expect(await sql.begin((tx) => authorizeRuntimeSourceIn(f.database, tx, id))).toBe(
          `file://${owned.repo}`,
        );
        return {
          commitSHA: String(op["expectedSha"] ?? newRevision),
          data: JSON.stringify({ lockfileHash: "sha256:lock1" }),
        };
      };
      f.hub.childOperation = async (id, op, timeoutMS) => {
        childOps.push({ id, ...op });
        childTimeouts.push(timeoutMS);
        const isRollback = String(op["operationId"] ?? "").endsWith(":rollback");
        if (scenario === "cold-reload-rollback-ok" && !isRollback)
          throw new Error("Simulated forward reload failure");
        if (scenario === "cold-reload-rollback-failed")
          throw new Error("Simulated forward & rollback reload failure");
      };

      const promote = makePromotionHarness(owned, activeRuntime);
      if (scenario === "warm-ready-sync-deliver") {
        await promote.run();
        const [changeRow] = await sql<{ state: string }[]>`
          SELECT state FROM kabiro.change WHERE id=${f.changeID}`;
        expect(changeRow?.state).toBe("delivered");
        expect(await previewAttemptID(owned)).toBe(original.id);
        expect((await activeRuntime.get(original.id))?.state).toBe("ready");
        expect((await activeRuntime.get(original.id))?.revision).toBe(newRevision);
        expect(owned.creates.get("Actor")).toBe(1);
        expect(owned.counts().deletes).toBe(0);
        expect(promote.retiredBranches()).toBe(1);
        expect(childTimeouts).toEqual([180_000]);
        await sql.begin((tx) =>
          substrateIsolatedGrantIn(
            tx,
            f.projectID,
            {
              isolatedID: substrateStagingOwner(f.projectID),
              isolatedKind: "staging",
              promotionID,
            },
            original.id,
            f.userID,
          ),
        );
        return;
      }

      const replacement = await activeRuntime.startStagingReplacement(promotionID, f.userID);
      if (!replacement) throw new Error("Replacement missing");

      if (expectWarm) {
        expect(replacement).toMatchObject({
          id: original.id,
          revision: newRevision,
          state: "ready",
        });
        expect(owned.creates.get("Actor")).toBe(1);
        expect(parentOps).toHaveLength(1);
        expect(parentOps[0]).toMatchObject({
          id: original.id,
          operationId: promotionID,
          action: "source-update",
          expectedSha: newRevision,
        });
        expect(childOps).toHaveLength(1);
        expect(childOps[0]).toMatchObject({
          id: original.id,
          operationId: promotionID,
          action: "runtime-reload",
        });
        expect(childTimeouts).toEqual([180_000]);
        expect(JSON.parse(String(childOps[0]?.["data"]))).toMatchObject({
          lockfileHash: "sha256:lock1",
        });
        await promote.run();
        expect(await previewAttemptID(owned)).toBe(original.id);
        expect((await activeRuntime.get(original.id))?.state).toBe("ready");
        expect(owned.counts().deletes).toBe(0);
        expect(promote.retiredBranches()).toBe(1);
      } else {
        expect(replacement.id).toBe(runtimeIdentity(promotionID, 1).attemptID);
        expect(replacement.id).not.toBe(original.id);
        expect(owned.creates.get("Actor")).toBe(2);
        if (scenario === "cold-reload-rollback-ok") {
          expect(parentOps).toHaveLength(2);
          expect(parentOps[1]).toMatchObject({
            id: original.id,
            operationId: `${promotionID}:rollback`,
            action: "source-update",
            expectedSha: owned.revision,
          });
          expect(childOps).toHaveLength(2);
          expect(childOps[1]).toMatchObject({
            id: original.id,
            operationId: `${promotionID}:rollback`,
            action: "runtime-reload",
          });
          expect((await activeRuntime.get(original.id))?.state).toBe("ready");
        }
        if (scenario === "cold-reload-rollback-failed")
          expect((await activeRuntime.get(original.id))?.state).toBe("failed");
        await activeRuntime.status(replacement.id, "ready");
        await promote.run();
        expect(await previewAttemptID(owned)).toBe(replacement.id);
        expect((await activeRuntime.get(original.id))?.state).toBe("stopped");
        expect(owned.counts().deletes).toBe(1);
        expect(promote.retiredBranches()).toBe(1);
      }
    }),
  60_000,
);

test.each([
  ["rejected-atespace", "provision_resources", "{atespace,rejected}", "true"],
  ["rejected-policy", "provision_resources", "{policy,rejected}", "true"],
  ["rejected-template", "provision_resources", "{template,rejected}", "true"],
  ["mismatched-revision", "provision_intent", "{revision}", JSON.stringify("f".repeat(40))],
  ["mismatched-repository", "provision_intent", "{repository}", '"file:///tampered"'],
  ["mismatched-createdBy", "provision_intent", "{createdBy}", null],
  ["mismatched-promotionID", "provision_intent", "{promotionID}", null],
] as const)(
  "substrateIsolatedGrantIn enforces restored SQL integrity predicates (%s)",
  (_label, column, path, value) =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const staging = await owned.controller().ensureStaging(f.projectID, f.userID);
      if (!staging) throw new Error("Staging missing");
      const owner = {
        isolatedID: substrateStagingOwner(f.projectID),
        isolatedKind: "staging" as const,
        promotionID: null,
      };
      const checkGrant = () =>
        sql.begin((tx) => substrateIsolatedGrantIn(tx, f.projectID, owner, staging.id, f.userID));
      await checkGrant();
      const jsonVal = value ?? JSON.stringify(uid());
      await sql.unsafe(
        `UPDATE kabiro.runtime_attempt SET ${column} = jsonb_set(${column}, $1::text[], $2::jsonb) WHERE id = $3`,
        [path, jsonVal, staging.id],
      );
      await expect(checkGrant()).rejects.toThrow(
        "Confirmed native isolated provisioning is required",
      );
    }),
  60_000,
);
