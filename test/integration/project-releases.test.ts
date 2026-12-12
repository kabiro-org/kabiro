import { expect, test } from "bun:test";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { releaseContract, releasePackageOwner } from "#domain/project";
import { runtimeIdentity, runtimePublicationToken } from "#domain/runtime";
import type { createForgejoClient } from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import type { ReleaseCredential } from "../../apps/kabiro/src/coding/releases/access-grants";
import { createReleaseController } from "../../apps/kabiro/src/coding/releases/controller";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";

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

async function withReleaseFixture<T>(
  run: (f: {
    database: ReleaseOpts["database"];
    userID: string;
    viewerID: string;
    projectID: string;
    makeController: (over?: Partial<ReleaseOpts>) => ReturnType<typeof createReleaseController>;
    insertAttempt: (id: string, state: string, over?: Record<string, unknown>) => Promise<unknown>;
  }) => Promise<T>,
) {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  const [userID, viewerID, projectID] = [uid(), uid(), uid()];
  const makeController = (over: Partial<ReleaseOpts> = {}) =>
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
    });
  const insertAttempt = (id: string, state: string, over: Record<string, unknown> = {}) =>
    database.client`UPDATE kabiro.project_release SET attempt=${attemptPayload(id, { state, ...over })}::jsonb WHERE id=${id}`;
  try {
    for (const [id, role] of [
      [userID, "developer"],
      [viewerID, "product-contributor"],
    ] as const) {
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},'Release proof',${`${id}@kabiro.invalid`},true)`;
      await database.client`INSERT INTO kabiro.account_access(user_id) VALUES(${id}) ON CONFLICT DO NOTHING`;
      if (id === userID)
        await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
          VALUES(${projectID},${`release-${projectID.slice(0, 8)}`},'Release proof','https://forge.example/kabiro/project.git','main','.kabiro/actor-template.json',${userID})`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${projectID},${id},${role},${id === userID},${userID})`;
    }
    return await run({ database, userID, viewerID, projectID, makeController, insertAttempt });
  } finally {
    await database.client.end();
    await fixture.dispose();
  }
}

test(
  "releases enforce Developer RBAC, recover source publication, and support access grant lifecycle",
  () =>
    withReleaseFixture(
      async ({ database, userID, viewerID, projectID, makeController, insertAttempt }) => {
        const sha = "a".repeat(40);
        const releaseID = uid();
        let creates = 0;
        let delivered = false;
        const accessStore = new Map<string, ReleaseCredential>();
        let readTokens = 0;
        const removed: string[] = [];

        const controller = makeController({
          secrets: {
            configured: true,
            read: async (k) => accessStore.get(k),
            create: async (k, v) => {
              accessStore.set(k, v);
            },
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
            revokeMachine: async (_r: unknown, _o: string, username: string) => {
              removed.push(username);
            },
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
    withReleaseFixture(async ({ database, userID, projectID, makeController, insertAttempt }) => {
      const sha = "a".repeat(40);
      const publicationID = uid();
      const signingKey = kabiroSigningSecret();
      const identity = runtimeIdentity(publicationID, 1);
      const contract = releaseContract.parse({ schemaVersion: 1, images: ["web"] });
      const store = new Map<string, ReleaseCredential>();
      let issued = 0;
      let revoked = 0;
      let cleanupAvailable = false;
      let jobs: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
      const previous = [
        ["KABIRO_FORGEJO_API_URL", process.env["KABIRO_FORGEJO_API_URL"]],
        ["KABIRO_FORGEJO_PUBLIC_URL", process.env["KABIRO_FORGEJO_PUBLIC_URL"]],
        ["KABIRO_FORGEJO_OWNER", process.env["KABIRO_FORGEJO_OWNER"]],
      ] as const;
      try {
        Object.assign(process.env, {
          KABIRO_FORGEJO_API_URL: "http://forgejo.internal:3000/api/v1/",
          KABIRO_FORGEJO_PUBLIC_URL: "https://forge.example",
          KABIRO_FORGEJO_OWNER: "kabiro",
        });
        await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,workflow,contract,notes,state,created_by)
        VALUES(${publicationID},${projectID},${publicationID},'1.2.4',${sha},'.forgejo/workflows/kabiro-release.yml',${JSON.stringify(contract)}::text::jsonb,'fixture','running',${userID})`;
        await insertAttempt(publicationID, "running", {
          dispatchIntendedAt: new Date().toISOString(),
          runId: 71,
          runnerUuid: uid(),
          runnerToken: "owned-token",
          jobHandle: "owned-job",
        });
        jobs = await nativeJobsFixture(database, projectID);
        expect(await jobs.startPublication(publicationID, userID)).toBe(identity.attemptID);

        const execution = jobs;
        const controlled = makeController({
          signingKey,
          secrets: {
            configured: true,
            read: async (k) => store.get(k),
            create: async (k, v) => {
              store.set(k, v);
            },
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
            revokeMachine: async () => {
              revoked++;
            },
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
        expect([revoked, (await controlled.credentials(credReq(), publicationID)).status]).toEqual([
          1, 409,
        ]);

        cleanupAvailable = true;
        await controlled.recover();
        expect(
          (
            await database.client`SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt WHERE id=${identity.attemptID}`
          )[0],
        ).toEqual({ confirmed: true });
        expect(execution.calls.filter((c) => c.method === "DeleteActor")).toHaveLength(1);
      } finally {
        await jobs?.close();
        for (const [k, v] of previous) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    }),
  60_000,
);
