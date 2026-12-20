import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { projectRelease } from "#db/schema";
import { releaseContract, releasePackageOwner } from "#domain/project";
import { runtimeIdentity, runtimePublicationToken } from "#domain/runtime";
import type { createForgejoClient } from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import {
  publicationWorkflow,
  type ReleaseCredential,
} from "../../apps/kabiro/src/coding/releases/access-grants";
import { createReleaseController } from "../../apps/kabiro/src/coding/releases/controller";
import {
  approveTicketRequirement,
  createMemorySecrets,
  deliveryPromotionJson,
  seedMember,
  seedProjectGraph,
  seedTicket,
  seedUser,
  sha,
  uid,
  withEnv,
  withTestDb,
} from "../fixtures/integration-helpers";
import { nativeJobsFixture } from "../fixtures/native-jobs";

type Forge = ReturnType<typeof createForgejoClient>;
type Pub = ReturnType<typeof createForgejoReleases>;
const mockPub = (over: Record<string, unknown>) =>
  ({
    configuredAccess: true,
    ensureMachine: async () => 1,
    gitGrant: async () => {},
    packageGrant: async () => {},
    ...over,
  }) as unknown as Pub;

test(
  "releases enforce RBAC, recover publication, revoke grants/Actors, and enforce Staging parity & history isolation",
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
          const { projectId: otherProjectID } = await seedProjectGraph(sql, {
            existingUserId: userID,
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
              apiURL: "https://forge.example/api/v1/",
              publicURL: "https://forge.example",
              owner: "kabiro",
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
                runtimeAttemptId: null,
                attemptCompletedAt: null,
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
              revokeMachine: async (_r: unknown, _o: string, u: string) => void removed.push(u),
              ensureRelease: async () => {
                if (!delivered) {
                  delivered = true;
                  throw new Error("lost response");
                }
                return "https://forge.example/kabiro/project/releases/tag/v1.2.3";
              },
            }),
          });
          const pub = { commandID: uid(), version: "1.2.3", commitSHA: shaA, notes: "" };
          await expect(ctl.publish(viewerID, projectID, pub)).rejects.toThrow("Developer");
          await expect(
            ctl.publish(userID, projectID, { ...pub, commandID: uid() }),
          ).rejects.toThrow("Staging");

          await sql`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,created_by) VALUES(${releaseID},${projectID},${releaseID},'1.2.3',${shaA},'n',${userID})`;
          await setAttempt(releaseID, "pending");
          await ctl.reconcile(userID, projectID, releaseID);
          await ctl.recover();
          expect((await ctl.view(userID, projectID)).releases[0]?.state).toBe("published");

          const [readID, rotID] = [uid(), uid()];
          const readIn = { commandID: readID, name: "Reader", scope: "git" as const };
          expect([
            (await ctl.createAccess(userID, projectID, readIn)).token,
            (await ctl.createAccess(userID, projectID, readIn)).token,
          ]).toEqual(["tok-1", null]);
          await expect(ctl.revokeAccess(userID, otherProjectID, readID)).rejects.toThrow(
            "not found",
          );
          expect((await ctl.rotateAccess(userID, projectID, readID, rotID)).token).toBe("tok-2");
          await ctl.revokeAccess(userID, projectID, rotID);
          expect([(await ctl.view(userID, projectID)).access, removed.length]).toEqual([[], 2]);

          // 2. Credential vending, Actor cleanup recovery, Staging parity gate, and history cap/isolation.
          const [pubID, signingKey] = [uid(), kabiroSigningSecret()];
          const identity = runtimeIdentity(pubID, 1);
          let [revoked, cleanupReady] = [0, false];
          await sql`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,contract,notes,state,created_by)
          VALUES(${pubID},${projectID},${pubID},'1.2.4',${shaA},${JSON.stringify(releaseContract.parse({ schemaVersion: 1, images: ["web"] }))}::text::jsonb,'f','running',${userID})`;
          await setAttempt(pubID, "running", {
            runId: 71,
            runnerUuid: uid(),
            runnerToken: "t",
            jobHandle: "j",
          });
          const execution = await nativeJobsFixture(database, projectID);
          try {
            expect(await execution.startPublication(pubID, userID)).toBe(identity.attemptID);
            const controlled = makeCtl({
              signingKey,
              runtime: {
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
            const cmd = { commandID: uid(), commitSHA: sha2, version: "2.0.0", notes: "Frozen" };
            const contract = releaseContract.parse({
              schemaVersion: 1,
              files: [{ name: "c", filename: "c.txt" }],
            });
            const tkID = await seedTicket(sql, projectID, userID, { title: "Src" });
            const revID = await approveTicketRequirement(
              sql,
              tkID,
              userID,
              JSON.stringify({ summary: "Delivered" }),
            );
            const chID = uid();
            await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
            VALUES(${chID},${projectID},${tkID},${revID},${`kabiro/change-${chID.replaceAll("-", "").slice(0, 12)}`},${sha2},'active',${userID})`;
            const staging = await execution.startStaging(userID, undefined, sha2);
            await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${staging}`;
            const adm = makeCtl({
              forge: {
                getDefaultBranch: async () => ({ headSha: sha2 }),
                getOptionalFile: async (_r: unknown, p: string) =>
                  p === publicationWorkflow
                    ? Bun.file("templates/release/kabiro-release.yml").text()
                    : JSON.stringify(contract),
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
            await expect(adm.publish(userID, projectID, cmd)).rejects.toThrow("Staging");
            await sql`UPDATE kabiro.change SET staging_promotion=${deliveryPromotionJson({ id: uid(), changeID: chID, commitSha: sha2, state: "succeeded", userID: null })}::text::jsonb WHERE id=${chID}`;
            const accepted = await adm.publish(userID, projectID, cmd);
            expect(await adm.publish(userID, projectID, cmd)).toEqual(accepted);
            await expect(adm.publish(userID, otherProjectID, cmd)).rejects.toThrow("identity");
          } finally {
            await execution.close();
          }
        },
      ),
    ),
  60_000,
);
