import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { project, projectRelease } from "#db/schema";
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
  seedMember,
  seedProjectGraph,
  seedUser,
  withEnv,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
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

function withReleaseFixture<T>(
  run: (f: {
    database: ReleaseOpts["database"];
    userID: string;
    viewerID: string;
    projectID: string;
    otherProjectID: string;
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
      const second = await seedProjectGraph(database.client, {
        existingUserId: seeded.userId,
        projectName: "Release proof",
        repositoryUrl: "https://forge.example/kabiro/project.git",
      });
      const viewerID = await seedUser(database.client, { name: "Release proof" });
      await seedMember(database.client, seeded.projectId, viewerID, {
        role: "product-contributor",
        manageProject: false,
        updatedBy: seeded.userId,
      });
      return await run({
        database,
        userID: seeded.userId,
        viewerID,
        projectID: seeded.projectId,
        otherProjectID: second.projectId,
        makeController: (over = {}) =>
          createReleaseController({
            database,
            signingKey: "owned-test-signing-key",
            secrets: { configured: false, read: async () => undefined, create: async () => {} },
            runtime: { startPublication: async () => {}, stop: async () => {} },
            forge: {} as ReturnType<typeof createForgejoClient>,
            publication: { configuredAccess: false } as ReturnType<typeof createForgejoReleases>,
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

test(
  "release admission enforces Staging parity, prevents concurrent/duplicate versions, and cleans up on end",
  () =>
    withReleaseFixture((f) =>
      withEnv({ KABIRO_FORGEJO_PUBLIC_URL: "https://forge.example" }, async () => {
        const sha = "b".repeat(40);
        const command = {
          commandID: uid(),
          commitSHA: sha,
          version: "2.0.0",
          notes: "Frozen notes",
        };
        const contract = releaseContract.parse({
          schemaVersion: 1,
          files: [{ name: "client", filename: "client.txt" }],
        });
        let head = sha;
        const [ticketID, revisionID, changeID] = [uid(), uid(), uid()];
        const canonical = JSON.stringify({ summary: "Delivered source" });
        await f.database.client.begin(async (sql) => {
          await sql`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${ticketID},${f.projectID},'Release source',${f.userID})`;
          await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by) VALUES(${revisionID},${ticketID},'requirement',1,${canonical},${createHash("sha256").update(canonical).digest("hex")},${f.userID})`;
          await sql`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionID},requirement_approved_by=${f.userID},requirement_approved_at=now() WHERE id=${ticketID}`;
          await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by) VALUES(${changeID},${f.projectID},${ticketID},${revisionID},${`kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`},${sha},'active',${f.userID})`;
          await sql`UPDATE kabiro.project SET staging_preview=${JSON.stringify({ state: "pending", revision: sha, runtimeAttemptId: null })}::jsonb WHERE id=${f.projectID}`;
        });
        const jobs = await nativeJobsFixture(f.database, f.projectID);
        try {
          const staging = await jobs.startStaging(f.userID);
          await f.database
            .client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${staging}`;

          const controller = f.makeController({
            secrets: { configured: true, read: async () => undefined, create: async () => {} },
            forge: {
              getDefaultBranch: async () => ({ headSha: head }),
              getOptionalFile: async (_r: unknown, path: string) =>
                path === publicationWorkflow
                  ? Bun.file("templates/release/kabiro-release.yml").text()
                  : JSON.stringify(contract),
              deleteRunner: async () => {},
            } as unknown as ReturnType<typeof createForgejoClient>,
            publication: {
              configuredAccess: true,
              protectReleaseTags: async () => {},
              dispatch: async () => {
                throw Error("Lost dispatch");
              },
              runs: async () => [],
            } as unknown as ReturnType<typeof createForgejoReleases>,
          });

          await expect(controller.publish(f.userID, f.projectID, command)).rejects.toThrow(
            "Staging",
          );
          const now = new Date().toISOString();
          await f.database
            .client`UPDATE kabiro.change SET staging_promotions=staging_promotions || ${JSON.stringify([{ id: uid(), ordinal: 1, commitSha: sha, previousRuntimeAttemptId: null, replacementRuntimeAttemptId: null, supersedesId: null, retryCommandId: null, state: "succeeded", lastError: null, activeKey: null, idempotencyKey: `delivery.promotion:${changeID}:1`, createdBy: null, requestedAt: now, updatedAt: now, completedAt: now }])}::jsonb WHERE id=${changeID}`;
          head = "c".repeat(40);
          await expect(controller.publish(f.userID, f.projectID, command)).rejects.toThrow(
            "Staging",
          );
          head = sha;

          const accepted = await controller.publish(f.userID, f.projectID, command);
          expect(await controller.publish(f.userID, f.projectID, command)).toEqual(accepted);
          await expect(controller.publish(f.userID, f.otherProjectID, command)).rejects.toThrow(
            "identity",
          );
          const conflict = await controller
            .publish(f.userID, f.projectID, { ...command, commandID: uid(), version: "2.0.1" })
            .catch((c: unknown) => c);
          expect(conflict).toBeInstanceOf(CommandError);
          expect(conflict).toMatchObject({ code: "conflict" });

          await controller.reconcile(f.userID, f.projectID, accepted.id);
          await controller.end(f.userID, f.projectID, accepted.id);
          const [ended] = await f.database.db
            .select()
            .from(projectRelease)
            .where(eq(projectRelease.id, accepted.id));
          expect(ended?.endedAt).not.toBeNull();
          expect(
            await controller
              .publish(f.userID, f.projectID, { ...command, commandID: uid() })
              .catch((c: unknown) => c),
          ).toMatchObject({ code: "conflict" });
        } finally {
          await jobs.close();
        }
      }),
    ),
  60_000,
);

test(
  "release access grants are project-isolated and recover failed revocations",
  () =>
    withReleaseFixture(async (f) => {
      const secrets = new Map<string, ReleaseCredential>();
      const id = uid();
      let revoked = 0,
        loseRevocation = true;
      const readGrant = () =>
        f.database.db
          .select({ releaseGrants: project.releaseGrants })
          .from(project)
          .where(eq(project.id, f.projectID))
          .then((r) => r[0]?.releaseGrants.find((g) => g.id === id));
      const controller = f.makeController({
        secrets: {
          configured: true,
          read: async (k) => secrets.get(k),
          create: async (k, v) => void secrets.set(k, v),
        },
        publication: {
          configuredAccess: true,
          ensureMachine: async () => {},
          packageGrant: async () => {},
          issueToken: async () => ({ id: 42, sha1: "synthetic-package-token" }),
          revokeMachine: async () => {
            revoked++;
            if (loseRevocation) throw Error("Lost revocation");
          },
        } as unknown as ReturnType<typeof createForgejoReleases>,
      });

      const input = { commandID: id, name: "Package reader", scope: "packages" as const };
      expect((await controller.createAccess(f.userID, f.projectID, input)).token).toBe(
        "synthetic-package-token",
      );
      await expect(controller.revokeAccess(f.userID, f.otherProjectID, id)).rejects.toThrow(
        "not found",
      );
      await expect(controller.rotateAccess(f.userID, f.otherProjectID, id, uid())).rejects.toThrow(
        "not found",
      );
      expect((await controller.view(f.userID, f.otherProjectID)).access).toEqual([]);

      await expect(controller.revokeAccess(f.userID, f.projectID, id)).rejects.toThrow(
        "Lost revocation",
      );
      expect((await readGrant())?.state).toBe("revoking");
      loseRevocation = false;
      await controller.recover();
      await eventually(
        async () => (await readGrant())?.state,
        (s) => s === "revoked",
        "Revocation did not settle",
      );
      expect(revoked).toBe(2);
    }),
  60_000,
);

test(
  "release history enforces project isolation, 100-row limit, and last-published tie break",
  () =>
    withReleaseFixture(async (f) => {
      const controller = f.makeController();
      const rows = Array.from({ length: 106 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${i.toString().padStart(12, "0")}`,
        commandId: uid(),
        projectId: f.projectID,
        version: `1.0.${i}`,
        commitSha: "a".repeat(40),
        notes: `Release ${i}`,
        createdBy: f.userID,
        state: i === 105 ? ("failed" as const) : ("published" as const),
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
        publishedAt:
          i >= 103 && i < 105
            ? new Date(Date.UTC(2026, 0, 2))
            : i === 105
              ? null
              : new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
      }));
      await f.database.db.insert(projectRelease).values([
        ...rows,
        {
          id: uid(),
          commandId: uid(),
          projectId: f.otherProjectID,
          version: "99.0.0",
          commitSha: "c".repeat(40),
          notes: "Other project",
          createdBy: f.userID,
          state: "published",
          publishedAt: new Date(Date.UTC(2026, 0, 3)),
        },
      ]);
      const view = await controller.view(f.userID, f.projectID);
      expect([view.releases.length, view.lastVersion, view.suggestions.patch]).toEqual([
        100,
        "1.0.104",
        "1.0.105",
      ]);
      expect(view.releases.some((r) => r.notes === "Other project")).toBe(false);
    }),
  60_000,
);
