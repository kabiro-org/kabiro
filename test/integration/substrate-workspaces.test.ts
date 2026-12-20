import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  hashConnectorToken,
  runtimeConnectorTokens,
  runtimeIdentity,
  runtimeProjectParentBootstrapToken,
} from "#domain/runtime";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { createDeliveryPromotion } from "../../apps/kabiro/src/coding/delivery/promotion";
import { runtimeAttemptSchema } from "../../apps/kabiro/src/coding/runtime/contracts";
import {
  authorizeRuntimeSourceIn,
  substrateStagingOwner,
} from "../../apps/kabiro/src/coding/runtime/substrate";
import { createRuntimeBootstrapEndpoint } from "../../apps/kabiro/src/coding/runtime/substrate-bootstrap";
import { substrateBootstrapCA } from "../../apps/kabiro/src/coding/runtime/substrate-template";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { appRuntimeOrigin } from "../../apps/kabiro/src/shared/runtime-origins";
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
  withTempDir,
  writeFixtureCa,
} from "../fixtures/integration-helpers";
import { nativeProjectTemplate } from "../fixtures/native-project";
import {
  createMockSubstrateStore,
  makeRuntimeSocket,
  makeSubstrateRuntime,
  markHubReady,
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
          >`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${f.projectID}`)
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
      >`SELECT actor_uid AS uid FROM kabiro.runtime_attempt WHERE id=${started.id}`;
      const endpoint = createRuntimeBootstrapEndpoint(f.database, secret);
      const res = await endpoint(
        new Request("https://kabiro.test/internal/runtime-bootstrap", {
          headers: {
            authorization: `Bearer ${runtimeProjectParentBootstrapToken(secret, f.projectID)}`,
            "X-Kabiro-Project-ID": f.projectID,
            "X-Kabiro-Runtime-Actor-UID": row?.uid ?? "",
          },
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        attemptId: string;
        assignment: {
          channels: Array<{ name: string }>;
          processes: Array<{ name: string; env?: Record<string, string> }>;
        };
      };
      expect(body.attemptId).toBe(started.id);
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
        authorization: `Bearer ${runtimeConnectorTokens(secret, started.id, 1).parent}`,
        "x-kabiro-runtime-attempt": started.id,
        "x-kabiro-runtime-generation": "1",
        "x-kabiro-connector-role": "parent",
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
        for (const role of ["parent", "child"] as const) {
          const sock = makeRuntimeSocket({
            kind: "connector",
            role,
            attemptID: started.id,
            generation: 1,
          });
          f.hub.open(sock);
          f.hub.message(sock, JSON.stringify({ type: "hello", role, channels: [] }));
        }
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
      const attempt1 = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
      await expect(runtime.ensureStaging(f.projectID, uid())).rejects.toThrow();
      await expect(runtime.ensureStaging(f.projectID, f.userID)).rejects.toBe(resumeFailure);
      expect((await runtime.get(attempt1))?.state).toBe("failed");
      expect((await runtime.stop(attempt1))?.state).toBe("stopped");
      resumeFailure = undefined;

      // Staging gen 2 succeeds, allows member resume, and promotes cleanly after merge.
      const original = await runtime.ensureStaging(f.projectID, f.userID);
      if (!original) throw new Error("Staging gen 2 missing");
      expect(
        await f.database.db.transaction((tx) => authorizeRuntimeSourceIn(tx, original.id)),
      ).toBe(forge.repositoryURL);
      const outsider = await seedUser(sql, { name: "Outsider" });
      await expect(runtime.resumeForApp(original.id, outsider)).rejects.toThrow();

      const [promotionID, reviewID] = [uid(), uid()];
      const verificationID = await seedVerification(sql, f.changeID, revision, f.userID);
      await sql`UPDATE kabiro.verification SET review_id=${reviewID},review_base_sha=${sha("a")},review_created_by=${f.userID},review_state='passed',review_result='{"verdict":"passed"}'::jsonb,review_completed_at=now() WHERE id=${verificationID}`;
      await seedApprovalAndMerge(sql, {
        changeID: f.changeID,
        verificationID,
        commitSha: revision,
        baseSha: sha("a"),
        userID: f.userID,
        candidateReviewID: reviewID,
        mergeState: "succeeded",
        changeState: "delivering",
        stagingPromotion: deliveryPromotionJson({
          id: promotionID,
          changeID: f.changeID,
          commitSha: revision,
          userID: f.userID,
          state: "pending",
          previousRuntimeAttemptId: original.id,
        }),
      });
      const replacement = await runtime.startStagingReplacement(promotionID, f.userID);
      if (!replacement) throw new Error("Replacement missing");
      markHubReady(f);
      await runtime.status(replacement.id, "ready");
      let retired = 0;
      await createDeliveryPromotion(
        f.database,
        runtime,
        { deleteRunner: async () => {} },
        async () => {
          retired++;
        },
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
      expect([
        (
          await sql`SELECT staging_attempt_id AS id FROM kabiro.project WHERE id=${f.projectID}`
        )[0]?.["id"],
        (await runtime.get(original.id))?.state,
        retired,
      ]).toEqual([replacement.id, "stopped", 1]);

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
          const [pubSpec] =
            await sql`SELECT spec FROM kabiro.runtime_attempt WHERE id=${pubAttempt?.id ?? ""}`;
          expect(JSON.stringify(pubSpec)).not.toContain("secret-pub-token");
          expect((await runtime.stop(pubAttempt?.id ?? ""))?.state).toBe("stopped");

          await sql`UPDATE kabiro.change SET state='active',head_sha=${revision} WHERE id=${f.changeID}`;
          await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,runner_uuid,runner_token,runner_job_handle)
          VALUES(${verID},${f.changeID},${revision},1,1,${f.userID},${uid()},'secret-ver-token','ver-job')`;
          const verAttempt = await runtime.startVerification(verID, f.userID);
          expect(verAttempt?.state).toBe("starting");
          const [verSpec] =
            await sql`SELECT spec FROM kabiro.runtime_attempt WHERE id=${verAttempt?.id ?? ""}`;
          expect(JSON.stringify(verSpec)).not.toContain("secret-ver-token");
          expect((await runtime.stop(verAttempt?.id ?? ""))?.state).toBe("stopped");
        },
      );
    }),
  60_000,
);
