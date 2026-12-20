import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { projectRelease, projectReleaseGrant } from "#db/schema";
import { releaseContract, releasePackageOwner } from "#domain/project";
import { runtimeIdentity, runtimePublicationToken } from "#domain/runtime";
import type { createForgejoClient } from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import {
  publicationWorkflow,
  type ReleaseCredential,
} from "../../apps/kabiro/src/coding/releases/access-grants";
import { createReleaseController } from "../../apps/kabiro/src/coding/releases/controller";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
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

type ReleaseOpts = Parameters<typeof createReleaseController>[0];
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
            userName: "Release",
            projectName: "Release",
            repositoryUrl: "https://forge.example/kabiro/project.git",
          });
          const { projectId: otherProjectID } = await seedProjectGraph(sql, {
            existingUserId: userID,
            projectName: "Release",
            repositoryUrl: "https://forge.example/kabiro/project.git",
          });
          const viewerID = await seedUser(sql, { name: "Viewer" });
          await seedMember(sql, projectID, viewerID, {
            role: "product-contributor",
            manageProject: false,
            updatedBy: userID,
          });

          const makeCtl = (over: Partial<ReleaseOpts> = {}) =>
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

          const [shaA, releaseID] = [sha("a"), uid()];
          let [creates, readTokens, delivered, failRevoke] = [0, 0, false, false];
          const removed: string[] = [];
          const ctl = makeCtl({
            forge: {
              getDefaultBranch: async () => ({ headSha: shaA }),
              listFiles: async () => [],
            } as unknown as Forge,
            publication: mockPub({
              issueToken: async () => ({ id: ++readTokens, sha1: `tok-${readTokens}` }),
              revokeMachine: async (_r: unknown, _o: string, u: string) => {
                if (failRevoke) {
                  failRevoke = false;
                  throw new Error("Lost revocation");
                }
                removed.push(u);
              },
              ensureRelease: async () => {
                if (!delivered) {
                  creates++;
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
          await expect(
            ctl.createAccess(viewerID, projectID, { commandID: uid(), name: "d", scope: "git" }),
          ).rejects.toThrow();

          await sql`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,created_by) VALUES(${releaseID},${projectID},${releaseID},'1.2.3',${shaA},'n',${userID})`;
          await setAttempt(releaseID, "pending");
          await ctl.reconcile(userID, projectID, releaseID);
          expect((await ctl.view(userID, projectID)).releases[0]?.state).toBe("publishing");
          await ctl.recover();
          expect([(await ctl.view(userID, projectID)).releases[0]?.state, creates]).toEqual([
            "published",
            1,
          ]);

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
          failRevoke = true;
          await expect(ctl.revokeAccess(userID, projectID, rotID)).rejects.toThrow(
            "Lost revocation",
          );
          expect(
            (
              await database.db
                .select({ id: projectReleaseGrant.id })
                .from(projectReleaseGrant)
                .where(eq(projectReleaseGrant.id, rotID))
            )[0]?.id,
          ).toBe(rotID);
          await ctl.revokeAccess(userID, projectID, rotID);
          await expect(ctl.revokeAccess(userID, projectID, rotID)).rejects.toThrow("not found");
          expect([(await ctl.view(userID, projectID)).access, readTokens, removed.length]).toEqual([
            [],
            2,
            2,
          ]);

          const [pubID, signingKey] = [uid(), kabiroSigningSecret()];
          const identity = runtimeIdentity(pubID, 1);
          let [issued, revoked, cleanupReady] = [0, 0, false];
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
                issueToken: async () => ({ id: ++issued, sha1: "pub-tok" }),
                revokeMachine: async () => void revoked++,
              }),
            });
            const credReq = (token = runtimePublicationToken(signingKey, pubID)) =>
              new Request(`https://kabiro.example/internal/releases/${pubID}/credentials`, {
                method: "POST",
                headers: { authorization: `Bearer ${token}` },
              });
            expect((await controlled.credentials(credReq("bad"), pubID)).status).toBe(403);
            const vended = await controlled.credentials(credReq(), pubID);
            expect([
              vended.status,
              "password" in ((await vended.json()) as Record<string, unknown>),
            ]).toEqual([200, false]);
            await expect(controlled.end(userID, projectID, pubID)).rejects.toThrow(
              "Cleanup unavailable",
            );
            expect([revoked, (await controlled.credentials(credReq(), pubID)).status]).toEqual([
              1, 409,
            ]);
            cleanupReady = true;
            await controlled.recover();
            expect([
              (
                await sql`SELECT state = 'stopped' AS confirmed FROM kabiro.runtime_attempt WHERE id=${identity.attemptID}`
              )[0],
              execution.calls.filter((c) => c.method === "DeleteActor").length,
            ]).toEqual([{ confirmed: true }, 1]);

            const sha2 = sha("b");
            const cmd = { commandID: uid(), commitSHA: sha2, version: "2.0.0", notes: "Frozen" };
            const contract = releaseContract.parse({
              schemaVersion: 1,
              files: [{ name: "c", filename: "c.txt" }],
            });
            let head = sha2;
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
                getDefaultBranch: async () => ({ headSha: head }),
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
            head = sha("c");
            await expect(adm.publish(userID, projectID, cmd)).rejects.toThrow("Staging");
            head = sha2;
            const accepted = await adm.publish(userID, projectID, cmd);
            expect(await adm.publish(userID, projectID, cmd)).toEqual(accepted);
            await expect(adm.publish(userID, otherProjectID, cmd)).rejects.toThrow("identity");
            expect(
              await adm
                .publish(userID, projectID, { ...cmd, commandID: uid(), version: "2.0.1" })
                .catch((c: unknown) => c),
            ).toBeInstanceOf(CommandError);
            await adm.reconcile(userID, projectID, accepted.id);
            await adm.end(userID, projectID, accepted.id);
            expect(
              (
                await database.db
                  .select()
                  .from(projectRelease)
                  .where(eq(projectRelease.id, accepted.id))
              )[0]?.endedAt,
            ).not.toBeNull();
            expect(
              await adm
                .publish(userID, projectID, { ...cmd, commandID: uid() })
                .catch((c: unknown) => c),
            ).toMatchObject({ code: "conflict" });

            await database.db.insert(projectRelease).values([
              ...Array.from({ length: 105 }, (_, i) => ({
                id: `00000000-0000-4000-8000-${i.toString().padStart(12, "0")}`,
                commandId: uid(),
                projectId: projectID,
                version: `1.0.${i}`,
                commitSha: shaA,
                notes: `R${i}`,
                createdBy: userID,
                state: "published" as const,
                createdAt: new Date(Date.UTC(2030, 0, 1, 0, 0, i)),
                publishedAt: new Date(Date.UTC(2030, 0, i >= 103 ? 2 : 1, 0, 0, i >= 103 ? 0 : i)),
              })),
              {
                id: uid(),
                commandId: uid(),
                projectId: otherProjectID,
                version: "99.0.0",
                commitSha: sha("c"),
                notes: "Other",
                createdBy: userID,
                state: "published" as const,
                publishedAt: new Date(Date.UTC(2030, 0, 3)),
              },
            ]);
            const view = await adm.view(userID, projectID);
            expect([
              view.releases.length,
              view.lastVersion,
              view.suggestions.patch,
              view.releases.some((r) => r.notes === "Other"),
            ]).toEqual([100, "1.0.104", "1.0.105", false]);
          } finally {
            await execution.close();
          }
        },
      ),
    ),
  60_000,
);
