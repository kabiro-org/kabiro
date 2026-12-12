import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { project, projectRelease } from "#db/schema";
import { releaseContract } from "#domain/project";
import type { createForgejoClient } from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import {
  publicationWorkflow,
  type ReleaseCredential,
} from "../../apps/kabiro/src/coding/releases/access-grants";
import { createReleaseController } from "../../apps/kabiro/src/coding/releases/controller";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";

const uid = () => crypto.randomUUID();
type ReleaseOpts = Parameters<typeof createReleaseController>[0];

async function withReleaseStore<T>(
  run: (f: {
    database: ReleaseOpts["database"];
    userID: string;
    projectID: string;
    otherProjectID: string;
    makeController: (over?: Partial<ReleaseOpts>) => ReturnType<typeof createReleaseController>;
  }) => Promise<T>,
) {
  const host = await kabiroProcess();
  const database = host.connect();
  const [userID, projectID, otherProjectID] = [uid(), uid(), uid()];
  const makeController = (over: Partial<ReleaseOpts> = {}) =>
    createReleaseController({
      database,
      signingKey: "owned-release-store-signing-key",
      apiURL: "https://forge.example/api/v1/",
      publicURL: "https://forge.example",
      owner: "kabiro",
      secrets: { configured: false, read: async () => undefined, create: async () => {} },
      runtime: { startPublication: async () => {}, stop: async () => {} },
      forge: {} as ReturnType<typeof createForgejoClient>,
      publication: { configuredAccess: false } as ReturnType<typeof createForgejoReleases>,
      ...over,
    });
  try {
    await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${userID},'Release store',${`${userID}@kabiro.invalid`},true)`;
    for (const id of [projectID, otherProjectID]) {
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${id},${`release-store-${id}`},'Release store','https://forge.example/kabiro/project.git','main','.kabiro/actor-template.json',${userID})`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${id},${userID},'developer',true,${userID})`;
    }
    return await run({ database, userID, projectID, otherProjectID, makeController });
  } finally {
    try {
      await database.client.end();
    } finally {
      await host.dispose();
    }
  }
}

test(
  "release admission enforces Staging parity, prevents concurrent/duplicate versions, and cleans up on end",
  () =>
    withReleaseStore(async (f) => {
      const previousOrigin = process.env["KABIRO_FORGEJO_PUBLIC_URL"];
      let jobs: Awaited<ReturnType<typeof nativeJobsFixture>> | undefined;
      const sha = "b".repeat(40);
      const command = { commandID: uid(), commitSHA: sha, version: "2.0.0", notes: "Frozen notes" };
      const contract = releaseContract.parse({
        schemaVersion: 1,
        files: [{ name: "client", filename: "client.txt" }],
      });
      let head = sha;
      const readRelease = (id: string) =>
        f.database.db
          .select()
          .from(projectRelease)
          .where(eq(projectRelease.id, id))
          .then((r) => r[0]);
      try {
        process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://forge.example";
        const [ticketID, revisionID, approvalID, changeID] = [uid(), uid(), uid(), uid()];
        const canonical = JSON.stringify({ summary: "Delivered source" });
        await f.database.client.begin(async (sql) => {
          await sql`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${ticketID},${f.projectID},'Release source',${f.userID})`;
          await sql`INSERT INTO kabiro.requirement_revision(id,ticket_id,ordinal,canonical_content,content_digest,created_by) VALUES(${revisionID},${ticketID},1,${canonical},${createHash("sha256").update(canonical).digest("hex")},${f.userID})`;
          await sql`UPDATE kabiro.ticket SET requirement_approval_id=${approvalID},approved_requirement_revision_id=${revisionID},requirement_approved_by=${f.userID},requirement_approved_at=now() WHERE id=${ticketID}`;
          await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,requirement_approval_id,branch_name,base_sha,state,created_by) VALUES(${changeID},${f.projectID},${ticketID},${approvalID},${`kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`},${sha},'active',${f.userID})`;
          await sql`UPDATE kabiro.project SET staging_preview=${JSON.stringify({ state: "pending", revision: sha, runtimeAttemptId: null })}::jsonb WHERE id=${f.projectID}`;
        });
        jobs = await nativeJobsFixture(f.database, f.projectID);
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

        await expect(controller.publish(f.userID, f.projectID, command)).rejects.toThrow("Staging");
        const now = new Date().toISOString();
        await f.database
          .client`UPDATE kabiro.change SET staging_promotions=staging_promotions || ${JSON.stringify([{ id: uid(), ordinal: 1, commitSha: sha, previousRuntimeAttemptId: null, replacementRuntimeAttemptId: null, supersedesId: null, retryCommandId: null, state: "succeeded", lastError: null, activeKey: null, idempotencyKey: `delivery.promotion:${changeID}:1`, createdBy: null, requestedAt: now, updatedAt: now, completedAt: now }])}::jsonb WHERE id=${changeID}`;
        head = "c".repeat(40);
        await expect(controller.publish(f.userID, f.projectID, command)).rejects.toThrow("Staging");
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
        expect((await readRelease(accepted.id))?.endedAt).not.toBeNull();
        expect(
          await controller
            .publish(f.userID, f.projectID, { ...command, commandID: uid() })
            .catch((c: unknown) => c),
        ).toMatchObject({ code: "conflict" });
      } finally {
        await jobs?.close();
        if (previousOrigin === undefined) delete process.env["KABIRO_FORGEJO_PUBLIC_URL"];
        else process.env["KABIRO_FORGEJO_PUBLIC_URL"] = previousOrigin;
      }
    }),
  60_000,
);

test(
  "release access grants are project-isolated and recover failed revocations",
  () =>
    withReleaseStore(async (f) => {
      const secrets = new Map<string, ReleaseCredential>();
      const id = uid();
      let revoked = 0;
      let loseRevocation = true;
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
          create: async (k, v) => {
            secrets.set(k, v);
          },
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
    withReleaseStore(async (f) => {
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
