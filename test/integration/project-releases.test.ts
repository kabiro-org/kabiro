import { expect, test } from "bun:test";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { releaseContract, releasePackageOwner } from "#domain/project";
import { runtimeIdentity, runtimePublicationToken } from "#domain/runtime";
import type { createForgejoClient } from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import type { ReleaseCredential } from "../../apps/kabiro/src/coding/releases/access-grants";
import { createReleaseController } from "../../apps/kabiro/src/coding/releases/controller";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { withEnv } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
type ReleaseOpts = Parameters<typeof createReleaseController>[0];

const attemptPayload = (id: string, overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    id,
    releaseId: id,
    commandId: id,
    ordinal: 1,
    state: "pending",
    dispatchIntendedAt: null,
    runId: null,
    runnerId: null,
    runnerUuid: null,
    runnerToken: null,
    jobHandle: null,
    runtimeAttemptId: null,
    cleanedAt: null,
    completedAt: null,
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

function withReleaseFixture<T>(
  run: (f: {
    database: ReleaseOpts["database"];
    userID: string;
    viewerID: string;
    projectID: string;
    makeController: (over?: Partial<ReleaseOpts>) => ReturnType<typeof createReleaseController>;
    insertAttempt: (id: string, state: string, over?: Record<string, unknown>) => Promise<unknown>;
  }) => Promise<T>,
) {
  return withOwnedResource(kabiroProcess, async (fixture) => {
    const database = fixture.connect();
    try {
      const seeded = await seedProjectGraph(database.client, {
        userName: "Release proof",
        projectName: "Release proof",
        repositoryUrl: "https://forge.example/kabiro/project.git",
      });
      const viewerID = uid();
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${viewerID},'Release proof',${`${viewerID}@kabiro.invalid`},true)`;
      await database.client`INSERT INTO kabiro.account_access(user_id) VALUES(${viewerID}) ON CONFLICT DO NOTHING`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${seeded.projectId},${viewerID},'product-contributor',false,${seeded.userId})`;
      return await run({
        database,
        userID: seeded.userId,
        viewerID,
        projectID: seeded.projectId,
        makeController: (over = {}) =>
          createReleaseController({
            database,
            signingKey: "owned-test-signing-key",
            secrets: { configured: false, read: async () => undefined, create: async () => {} },
            runtime: { startPublication: async () => {}, stop: async () => {} },
            forge: {} as ReturnType<typeof createForgejoClient>,
            publication: {} as ReturnType<typeof createForgejoReleases>,
            apiURL: "https://forge.example/api/v1/",
            publicURL: "https://forge.example",
            owner: "kabiro",
            ...over,
          }),
        insertAttempt: (id, state, over = {}) =>
          database.client`UPDATE kabiro.project_release SET attempt=${attemptPayload(id, { state, ...over })}::jsonb WHERE id=${id}`,
      });
    } finally {
      await database.client.end();
    }
  });
}

test(
  "releases enforce Developer RBAC, recover source publication, and support access grant lifecycle",
  () =>
    withReleaseFixture(
      async ({ database, userID, viewerID, projectID, makeController, insertAttempt }) => {
        const sha = "a".repeat(40);
        const releaseID = uid();
        let creates = 0,
          delivered = false,
          readTokens = 0;
        const accessStore = new Map<string, ReleaseCredential>();
        const removed: string[] = [];

        const controller = makeController({
          secrets: {
            configured: true,
            read: async (k) => accessStore.get(k),
            create: async (k, v) => void accessStore.set(k, v),
          },
          forge: {
            getDefaultBranch: async () => ({ headSha: sha }),
            listFiles: async () => [],
          } as unknown as ReturnType<typeof createForgejoClient>,
          publication: {
            configuredAccess: true,
            ensureMachine: async () => 1,
            gitGrant: async () => {},
            issueToken: async () => ({
              id: ++readTokens,
              sha1: `synthetic-read-token-${readTokens}`,
            }),
            revokeMachine: async (_r: unknown, _o: string, username: string) =>
              void removed.push(username),
            ensureRelease: async () => {
              if (!delivered) {
                creates++;
                delivered = true;
                throw new Error("lost response");
              }
              return "https://forge.example/kabiro/project/releases/tag/v1.2.3";
            },
          } as unknown as ReturnType<typeof createForgejoReleases>,
        });

        const publishInput = { commandID: uid(), version: "1.2.3", commitSHA: sha, notes: "" };
        await expect(controller.publish(viewerID, projectID, publishInput)).rejects.toThrow(
          "Developer",
        );
        await expect(
          controller.publish(userID, projectID, { ...publishInput, commandID: uid() }),
        ).rejects.toThrow("Staging");
        await expect(
          controller.createAccess(viewerID, projectID, {
            commandID: uid(),
            name: "denied",
            scope: "git",
          }),
        ).rejects.toThrow();

        await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,created_by) VALUES(${releaseID},${projectID},${releaseID},'1.2.3',${sha},'notes',${userID})`;
        await insertAttempt(releaseID, "pending");
        await controller.reconcile(userID, projectID, releaseID);
        expect((await controller.view(userID, projectID)).releases[0]?.state).toBe("uncertain");
        await controller.recover();
        expect([(await controller.view(userID, projectID)).releases[0]?.state, creates]).toEqual([
          "published",
          1,
        ]);

        const [readID, rotationID] = [uid(), uid()];
        const readInput = { commandID: readID, name: "External Git reader", scope: "git" as const };
        expect((await controller.createAccess(userID, projectID, readInput)).token).toBe(
          "synthetic-read-token-1",
        );
        expect((await controller.createAccess(userID, projectID, readInput)).token).toBeNull();
        expect((await controller.rotateAccess(userID, projectID, readID, rotationID)).token).toBe(
          "synthetic-read-token-2",
        );
        await controller.revokeAccess(userID, projectID, rotationID);
        await controller.revokeAccess(userID, projectID, rotationID);
        expect([readTokens, removed.length]).toEqual([2, 2]);
      },
    ),
  60_000,
);

test(
  "ending a running publication revokes credentials, blocks vending, and cleans up native Actor",
  () =>
    withReleaseFixture(({ database, userID, projectID, makeController, insertAttempt }) =>
      withEnv(
        {
          KABIRO_FORGEJO_API_URL: "http://forgejo.internal:3000/api/v1/",
          KABIRO_FORGEJO_PUBLIC_URL: "https://forge.example",
          KABIRO_FORGEJO_OWNER: "kabiro",
        },
        async () => {
          const sha = "a".repeat(40);
          const publicationID = uid();
          const signingKey = kabiroSigningSecret();
          const identity = runtimeIdentity(publicationID, 1);
          const contract = releaseContract.parse({ schemaVersion: 1, images: ["web"] });
          const store = new Map<string, ReleaseCredential>();
          let issued = 0,
            revoked = 0,
            cleanupAvailable = false;
          await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,contract,notes,state,created_by)
            VALUES(${publicationID},${projectID},${publicationID},'1.2.4',${sha},${JSON.stringify(contract)}::text::jsonb,'fixture','running',${userID})`;
          await insertAttempt(publicationID, "running", {
            dispatchIntendedAt: new Date().toISOString(),
            runId: 71,
            runnerUuid: uid(),
            runnerToken: "owned-token",
            jobHandle: "owned-job",
          });
          const execution = await nativeJobsFixture(database, projectID);
          try {
            expect(await execution.startPublication(publicationID, userID)).toBe(
              identity.attemptID,
            );
            const controlled = makeController({
              signingKey,
              secrets: {
                configured: true,
                read: async (k) => store.get(k),
                create: async (k, v) => void store.set(k, v),
              },
              runtime: {
                startPublication: async () => {
                  throw Error("Must not start another publication");
                },
                stop: async (id) => {
                  if (!cleanupAvailable) throw Error("Cleanup unavailable");
                  await execution.stop(id);
                },
              },
              publication: {
                configuredAccess: true,
                run: async () => ({
                  id: 71,
                  index_in_repo: 7,
                  commit_sha: sha,
                  event: "workflow_dispatch",
                  workflow_id: "kabiro-release.yml",
                  status: "running",
                  html_url: "https://forge.example/owned",
                  trigger_user: { login: "kabiro" },
                  event_payload: JSON.stringify({
                    inputs: {
                      kabiro_release_id: publicationID,
                      version: "1.2.4",
                      package_owner: releasePackageOwner(projectID),
                    },
                  }),
                }),
                attestTask: async () => true,
                versionExists: async () => false,
                ensureMachine: async () => 1,
                packageGrant: async () => {},
                issueToken: async () => ({ id: ++issued, sha1: "synthetic-publication-token" }),
                revokeMachine: async () => void revoked++,
              } as unknown as ReturnType<typeof createForgejoReleases>,
            });

            const credReq = (token = runtimePublicationToken(signingKey, publicationID)) =>
              new Request(`https://kabiro.example/internal/releases/${publicationID}/credentials`, {
                method: "POST",
                headers: { authorization: `Bearer ${token}` },
              });
            expect((await controlled.credentials(credReq("bad-token"), publicationID)).status).toBe(
              403,
            );
            const vended = await controlled.credentials(credReq(), publicationID);
            expect(vended.status).toBe(200);
            expect(await vended.json()).not.toHaveProperty("password");

            await expect(controlled.end(userID, projectID, publicationID)).rejects.toThrow(
              "Cleanup unavailable",
            );
            expect([
              revoked,
              (await controlled.credentials(credReq(), publicationID)).status,
            ]).toEqual([1, 409]);

            cleanupAvailable = true;
            await controlled.recover();
            expect(
              (
                await database.client`SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt WHERE id=${identity.attemptID}`
              )[0],
            ).toEqual({ confirmed: true });
            expect(execution.calls.filter((c) => c.method === "DeleteActor")).toHaveLength(1);
          } finally {
            await execution.close();
          }
        },
      ),
    ),
  60_000,
);
