import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { projectRelease } from "#db/schema";
import { releaseContract, releasePackageOwner } from "#domain/project";
import { runtimePublicationToken } from "#domain/runtime";
import type { createForgejoClient } from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import {
  createReleaseController,
  publicationWorkflow,
  type ReleaseCredential,
} from "../../apps/kabiro/src/coding/releases/controller";
import {
  approveTicketRequirement,
  createMemorySecrets,
  seedMember,
  seedProjectGraph,
  seedTicket,
  seedUser,
  sha,
  uid,
  withEnv,
  withTestDb,
} from "../fixtures/integration-helpers";
import { nativeJobsFixture } from "../fixtures/substrate";

type Forge = ReturnType<typeof createForgejoClient>;
type Pub = ReturnType<typeof createForgejoReleases>;
const mockPub = (over: Record<string, unknown>) =>
  ({
    configuredAccess: true,
    ensureMachine: async () => 1,
    packageGrant: async () => {},
    ...over,
  }) as unknown as Pub;

test.each(["publish-ended", "runner-ended", "runner-replaced"] as const)(
  "release CAS rejects stale %s without starting or leaking a runner",
  (race) =>
    withTestDb(async (database) => {
      const { userId, projectId } = await seedProjectGraph(database.client, {
        repositoryUrl: "https://forge.example/kabiro/project.git",
      });
      const id = uid();
      const runnerUUID = uid();
      const replacementUUID = uid();
      const contract =
        race === "publish-ended"
          ? null
          : releaseContract.parse({ schemaVersion: 1, images: ["web"] });
      await database.db.insert(projectRelease).values({
        id,
        projectId,
        version: "1.0.0",
        commitSha: sha("a"),
        notes: "",
        state: "running",
        createdBy: userId,
        contract,
        runId: contract ? 1 : null,
        jobHandle: contract ? "job" : null,
      });
      let started = 0;
      const revoked: number[] = [];
      const loseClaim = () =>
        database.db
          .update(projectRelease)
          .set(
            race === "runner-replaced"
              ? { runnerUuid: replacementUUID, runnerId: 9 }
              : { state: "failed" },
          )
          .where(eq(projectRelease.id, id));
      const ctl = createReleaseController({
        database,
        signingKey: "test-key",
        secrets: createMemorySecrets(new Map()),
        publicURL: "https://forge.example",
        runtime: {
          get: async () => ({ state: "ready" }),
          startPublication: async () => {
            started++;
          },
          stop: async () => {},
        },
        forge: {
          registerEphemeralRunner: async () => {
            await loseClaim();
            return { id: 7, uuid: runnerUUID, token: "runner-token" };
          },
          deleteRunner: async (_repo: unknown, runner: number) => {
            revoked.push(runner);
          },
        } as unknown as Forge,
        publication: mockPub({
          run: async () => ({ id: 1, status: "running", html_url: null }),
          ensureRelease: async () => {
            await loseClaim();
            return "https://forge.example/release";
          },
        }),
      });
      try {
        await ctl.reconcile(userId, projectId, id);
        const [row] = await database.db
          .select()
          .from(projectRelease)
          .where(eq(projectRelease.id, id));
        expect(started).toBe(0);
        expect(row?.state).toBe(race === "runner-replaced" ? "running" : "failed");
        expect(row?.runnerUuid).toBe(race === "runner-replaced" ? replacementUUID : null);
        expect(row?.releaseUrl).toBeNull();
        expect(row?.endedAt).toBeNull();
        expect(revoked).toEqual(race === "publish-ended" ? [] : [7]);
      } finally {
        await ctl.close();
      }
    }),
);

test.each(["runner", "actor"] as const)(
  "published release automatically retries failed %s cleanup without republishing",
  (kind) =>
    withTestDb(async (database) => {
      const { userId, projectId } = await seedProjectGraph(database.client, {
        repositoryUrl: "https://forge.example/kabiro/project.git",
      });
      const id = uid();
      await database.client`INSERT INTO kabiro.project_release(id, project_id, version, commit_sha, notes, state, created_by, runner_id) VALUES(${id}, ${projectId}, '1.0.0', ${sha("a")}, '', 'running', ${userId}, ${kind === "runner" ? 1 : null})`;
      if (kind === "actor")
        await database.client`INSERT INTO kabiro.workspace(id,project_id,kind,branch,revision,atespace,actor_name,created_by) VALUES(${id},${projectId},'publication','main',${sha("a")},'owned','publication',${userId})`;
      let publications = 0;
      let attempts = 0;
      const finished = Promise.withResolvers<void>();
      const cleanup = async () => {
        if (++attempts === 1) throw new Error("Cleanup unavailable");
        finished.resolve();
      };
      const ctl = createReleaseController({
        database,
        signingKey: "owned-test-key",
        secrets: createMemorySecrets(new Map()),
        publicURL: "https://forge.example",
        runtime: {
          get: async () => ({ state: "ready" }),
          startPublication: async () => {},
          stop: cleanup,
        },
        forge: { deleteRunner: cleanup } as unknown as Forge,
        publication: mockPub({
          configuredAccess: false,
          ensureRelease: async () => {
            publications++;
            return "https://forge.example/release";
          },
        }),
      });
      try {
        await ctl.reconcile(userId, projectId, id);
        expect((await ctl.view(userId, projectId)).releases[0]).toMatchObject({
          state: "published",
          endedAt: null,
        });
        await finished.promise;
        expect([publications, attempts]).toEqual([1, 2]);
      } finally {
        await ctl.close();
      }
    }),
  30_000,
);

test(
  "releases enforce RBAC, recover publication, revoke grants/Actors, and publish from latest delivered default-branch revision",
  () =>
    withTestDb((database) =>
      withEnv(
        {
          KABIRO_FORGEJO_API_URL: "http://forgejo.internal:3000/api/v1/",
          KABIRO_FORGEJO_PUBLIC_URL: "https://forge.example",
          KABIRO_FORGEJO_OWNER: "kabiro",
        },
        async () => {
          const sql = database.client;
          const { userId: userID, projectId: projectID } = await seedProjectGraph(sql, {
            repositoryUrl: "https://forge.example/kabiro/project.git",
          });
          const viewerID = await seedUser(sql, { name: "Viewer" });
          await seedMember(sql, projectID, viewerID, {
            role: "product-contributor",
            updatedBy: userID,
          });

          const makeCtl = (over: Partial<Parameters<typeof createReleaseController>[0]> = {}) =>
            createReleaseController({
              database,
              signingKey: "owned-test-signing-key",
              secrets: createMemorySecrets(new Map<string, ReleaseCredential>()),
              runtime: { startPublication: async () => {}, stop: async () => {} },
              forge: {} as Forge,
              publication: { configuredAccess: false } as Pub,
              publicURL: "https://forge.example",
              ...over,
            });
          const setAttempt = (
            id: string,
            state: (typeof projectRelease.$inferSelect)["state"],
            over: Partial<typeof projectRelease.$inferInsert> = {},
          ) =>
            database.db
              .update(projectRelease)
              .set({
                state,
                runId: null,
                runnerId: null,
                runnerUuid: null,
                runnerToken: null,
                jobHandle: null,
                endedAt: null,
                ...over,
              })
              .where(eq(projectRelease.id, id));

          // 1. RBAC, publication recovery, and access grant create/rotate/revoke.
          const [shaA, releaseID] = [sha("a"), uid()];
          let [readTokens, delivered] = [0, false];
          const removed: string[] = [];
          const ctl = makeCtl({
            forge: {
              getDefaultBranch: async () => ({ headSha: shaA }),
              listFiles: async () => [],
            } as unknown as Forge,
            publication: mockPub({
              issueToken: async () => ({ id: ++readTokens, sha1: `tok-${readTokens}` }),
              revokeMachine: async (_o: string, u: string) => void removed.push(u),
              ensureRelease: async () => {
                if (!delivered) {
                  delivered = true;
                  throw new Error("lost response");
                }
                return "https://forge.example/kabiro/project/releases/tag/v1.2.3";
              },
            }),
          });
          const pub = { version: "1.2.3", commitSHA: shaA, notes: "" };
          await expect(ctl.publish(viewerID, projectID, pub)).rejects.toThrow("Developer");
          await expect(ctl.publish(userID, projectID, pub)).rejects.toThrow("delivered");

          await sql`INSERT INTO kabiro.project_release(id,project_id,version,commit_sha,notes,created_by) VALUES(${releaseID},${projectID},'1.2.3',${shaA},'n',${userID})`;
          await setAttempt(releaseID, "running");
          await ctl.reconcile(userID, projectID, releaseID);
          await ctl.recover();
          expect((await ctl.view(userID, projectID)).releases[0]?.state).toBe("published");

          // 2. Credential vending, Actor cleanup recovery, Staging parity gate, and history cap/isolation.
          const [pubID, signingKey] = [uid(), kabiroSigningSecret()];
          let [revoked, cleanupReady] = [0, false];
          await sql`INSERT INTO kabiro.project_release(id,project_id,version,commit_sha,contract,notes,state,created_by)
          VALUES(${pubID},${projectID},'1.2.4',${shaA},${JSON.stringify(releaseContract.parse({ schemaVersion: 1, images: ["web"] }))}::text::jsonb,'f','running',${userID})`;
          await setAttempt(pubID, "running", {
            runId: 71,
            runnerUuid: uid(),
            runnerToken: "t",
            jobHandle: "j",
          });
          const execution = await nativeJobsFixture(database, projectID);
          try {
            expect(await execution.startPublication(pubID, userID)).toBe(pubID);
            const controlled = makeCtl({
              signingKey,
              runtime: {
                get: async () => ({ state: "ready" }),
                startPublication: async () => {
                  throw Error("No restart");
                },
                stop: async (id) => {
                  if (!cleanupReady) throw Error("Cleanup unavailable");
                  await execution.stop(id);
                },
              },
              publication: mockPub({
                run: async () => ({
                  id: 71,
                  index_in_repo: 7,
                  commit_sha: shaA,
                  event: "workflow_dispatch",
                  workflow_id: "kabiro-release.yml",
                  status: "running",
                  html_url: "https://forge.example/owned",
                  trigger_user: { login: "kabiro" },
                  event_payload: JSON.stringify({
                    inputs: {
                      kabiro_release_id: pubID,
                      version: "1.2.4",
                      package_owner: releasePackageOwner(projectID),
                    },
                  }),
                }),
                issueToken: async () => ({ id: 9, sha1: "pub-tok" }),
                revokeMachine: async () => {
                  revoked++;
                },
              }),
            });
            const credReq = (token = runtimePublicationToken(signingKey, pubID)) =>
              new Request(`https://kabiro.example/internal/releases/${pubID}/credentials`, {
                method: "POST",
                headers: { authorization: `Bearer ${token}` },
              });
            expect((await controlled.credentials(credReq("bad"), pubID)).status).toBe(403);
            expect((await controlled.credentials(credReq(), pubID)).status).toBe(200);
            await expect(controlled.end(userID, projectID, pubID)).rejects.toThrow(
              "Cleanup unavailable",
            );
            expect([revoked, (await controlled.credentials(credReq(), pubID)).status]).toEqual([
              1, 409,
            ]);
            cleanupReady = true;
            await controlled.recover();
            expect(execution.calls.filter((c) => c.method === "DeleteActor").length).toBe(1);

            const sha2 = sha("b");
            const cmd = { commitSHA: sha2, version: "2.0.0", notes: "Frozen" };
            const contract = releaseContract.parse({
              schemaVersion: 1,
              files: [{ name: "c", filename: "c.txt" }],
            });
            const tkID = await seedTicket(sql, projectID, userID, { title: "Src" });
            await approveTicketRequirement(
              sql,
              tkID,
              userID,
              JSON.stringify({ summary: "Delivered" }),
            );
            await sql`UPDATE kabiro.ticket SET branch_name=${`kabiro/change-${tkID.replaceAll("-", "").slice(0, 12)}`}, base_sha=${sha2} WHERE id=${tkID}`;
            const adm = makeCtl({
              forge: {
                getDefaultBranch: async () => ({ headSha: sha2 }),
                getOptionalFile: async (_r: unknown, p: string) =>
                  p === publicationWorkflow
                    ? `name: Kabiro release
on:
  workflow_dispatch:
    inputs:
      kabiro_release_id: { required: true, type: string }
      version: { required: true, type: string }
      package_owner: { required: true, type: string }
jobs:
  publish:
    runs-on: [kabiro-publication, "kabiro-release-\${{ inputs.kabiro_release_id }}"]
    steps:
      - run: node .kabiro/publish.mjs "\${{ inputs.package_owner }}"
`
                    : JSON.stringify({ version: 1, release: contract }),
                deleteRunner: async () => {},
              } as unknown as Forge,
              publication: mockPub({
                protectReleaseTags: async () => {},
                dispatch: async () => {
                  throw Error("Lost");
                },
                runs: async () => [],
              }),
            });
            await expect(adm.publish(userID, projectID, cmd)).rejects.toThrow("delivered");
            await sql`UPDATE kabiro.ticket SET merge_sha=${sha2}, delivered_at=now(), state='done' WHERE id=${tkID}`;
            const accepted = await adm.publish(userID, projectID, cmd);
            expect(accepted.id).toBeTruthy();
            await expect(adm.publish(userID, projectID, cmd)).rejects.toThrow("version exists");
          } finally {
            await execution.close();
          }
        },
      ),
    ),
  60_000,
);
