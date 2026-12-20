import { expect, test } from "bun:test";
import type { RepositoryMirror } from "#domain/project";
import { createForgejoClient, ForgeHttpError } from "#forge/forge";
import { createProjectAppPreviews } from "../../apps/kabiro/src/coding/runtime/previews";
import { createRepositoryMirrorController } from "../../apps/kabiro/src/integrations/repository-mirrors/controller";
import { kabiroForgeSource } from "../../apps/kabiro/src/planning/knowledge/forge-source";
import { createForgeAccessReconciliation } from "../../apps/kabiro/src/platform/access/forge";
import { fixture } from "../fixtures/change-agent-turns";
import {
  seedDeveloper,
  seedProjectGraph,
  seedUser,
  sha,
  uid,
  withEnv,
  withMockHttpServer,
  withTestDb,
} from "../fixtures/integration-helpers";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

test(
  "Forge branch protection, origin admission, declared App previews without compute, and repository mirrors",
  () =>
    withTestDb(
      async (database) => {
        const sql = database.client;
        const owned = await fixture(undefined, undefined, database);
        try {
          const [rev, publicURL] = [sha("a"), "https://git.owned.invalid"];
          await sql`UPDATE kabiro.project SET repository_url=${`${publicURL}/kabiro/repo.git`} WHERE id=${owned.projectID}`;

          // 1. Branch protection protects verification workflow file.
          const protections: Array<{ protectedFiles?: string | undefined }> = [];
          const access = createForgeAccessReconciliation({
            database,
            owner: "kabiro",
            forge: {
              protectBranch: async (i) => {
                protections.push(i);
              },
            },
          });
          await access.protectMain(owned.projectID, "repo", "main");
          expect(protections.at(-1)?.protectedFiles).toBe(
            ".forgejo/workflows/kabiro-verification.yml",
          );

          // 2. Declared Project & personal workspace Apps discoverable without compute or Connector.
          await withMockHttpServer(
            (req) => {
              const p = new URL(req.url).pathname;
              if (p === "/api/v1/repos/owned/app")
                return Response.json({
                  name: "app",
                  owner: { login: "owned" },
                  default_branch: "main",
                });
              if (p.endsWith("/branches/main"))
                return Response.json({ name: "main", commit: { id: rev } });
              return Response.json({
                encoding: "base64",
                sha: sha("b"),
                content: Buffer.from(
                  '{"version":1,"primaryApp":"web","apps":[{"id":"web","label":"Site","command":["node","s.mjs"],"port":4300,"healthPath":"/"},{"id":"editor","label":"Editor","command":["node","e.mjs"],"port":3002,"healthPath":"/"}]}',
                ).toString("base64"),
              });
            },
            ({ url: forgeOrigin }) =>
              withEnv(
                {
                  KABIRO_FORGEJO_API_URL: `${forgeOrigin}/api/v1/`,
                  KABIRO_FORGEJO_PUBLIC_URL: publicURL,
                  KABIRO_FORGEJO_TOKEN: "tok",
                  KABIRO_FORGEJO_OWNER: "owned",
                },
                async () => {
                  const { projectId: previewProj } = await seedProjectGraph(sql, {
                    existingUserId: owned.userID,
                    repositoryUrl: `${publicURL}/owned/app.git`,
                    membership: { role: "developer", manageProject: false },
                  });
                  const contributor = await seedDeveloper(sql, previewProj, owned.userID, {
                    role: "product-contributor",
                  });
                  const stranger = await seedUser(sql, { name: "Stranger" });
                  await sql`UPDATE kabiro.project SET setup_readiness = jsonb_set(setup_readiness, '{configuration}'::text[], '{"state":"ready"}'::jsonb) WHERE id=${previewProj}`;
                  const ws = uid();
                  await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by) VALUES(${ws},${previewProj},'personal',${owned.userID},'main',${rev},${owned.userID})`;
                  const attempt = await recordUncreatedWorkspaceAttempt(database, {
                    workspaceID: ws,
                    createdBy: owned.userID,
                    generation: 1,
                    connectorURL: "wss://owned-app-preview.invalid/internal/runtime-connect",
                  });
                  await sql`UPDATE kabiro.runtime_attempt SET state='ready',declared_apps='["app","app-editor"]'::jsonb WHERE id=${attempt}`;
                  const previews = createProjectAppPreviews(
                    database,
                    createForgejoClient({ apiURL: `${forgeOrigin}/api/v1/`, token: "tok" }),
                    () => {
                      throw Error("Must not require live Connector");
                    },
                  );
                  await expect(previews(previewProj, stranger)).rejects.toThrow(
                    "Project not found",
                  );
                  expect((await previews(previewProj, contributor)).map((a) => a.channel)).toEqual([
                    "app",
                    "app-editor",
                  ]);
                  expect(
                    (await previews(previewProj, owned.userID)).some(
                      (a) => a.attemptID === attempt,
                    ),
                  ).toBe(true);
                  await sql`UPDATE kabiro.project SET repository_url='file:///owned/app.git' WHERE id=${previewProj}`;
                  await expect(previews(previewProj, owned.userID)).rejects.toThrow(
                    "configured Kabiro Forgejo",
                  );
                  expect(kabiroForgeSource(`${publicURL}/owned/app.git`)).toEqual({
                    owner: "owned",
                    name: "app",
                  });
                },
              ),
          );

          // 3. Repository mirrors enforce admin authority, URL allowlist, and Forgejo CRUD/sync.
          const { userId: actor, projectId: mirrorProj } = await seedProjectGraph(sql, {
            repositoryUrl: "https://forge.kabiro.test/kabiro/source",
            admin: true,
            membership: false,
          });
          const outsider = await seedUser(sql, { name: "Outsider" });
          const mirrors: RepositoryMirror[] = [];
          const targetURL = "https://github.com/team/backup.git";
          const mirrorIn = {
            commandID: uid(),
            targetURL,
            username: "git-user",
            token: "private-mirror-token",
            confirmOverwrite: true as const,
          };
          const mirrorCtl = createRepositoryMirrorController({
            database,
            apiURL: "https://forge.kabiro.test/api/v1/",
            publicURL: "https://forge.kabiro.test",
            owner: "kabiro",
            allowedOrigins: ["https://github.com"],
            forge: {
              pushMirrors: {
                list: async () => mirrors.map((v) => ({ ...v })),
                create: async (_r, v) => {
                  if (mirrors.some((m) => m.targetURL === v.targetURL))
                    throw new ForgeHttpError(422, "dup");
                  const m = {
                    remoteName: "remote_mirror_1",
                    targetURL,
                    syncOnCommit: true,
                    interval: "1h0m0s",
                    branchFilter: "",
                    lastAttempt: null,
                    failed: false,
                  };
                  mirrors.push(m);
                  return m;
                },
                sync: async () => {
                  for (const m of mirrors) m.lastAttempt = new Date().toISOString();
                },
                remove: async (_r, name) => {
                  const i = mirrors.findIndex((v) => v.remoteName === name);
                  if (i < 0) throw new ForgeHttpError(404, "missing");
                  mirrors.splice(i, 1);
                },
              },
            },
          });
          await expect(mirrorCtl.create(outsider, mirrorProj, mirrorIn)).rejects.toThrow(
            "System Manager",
          );
          await expect(
            mirrorCtl.create(actor, mirrorProj, {
              ...mirrorIn,
              targetURL: "https://metadata.invalid/repo",
            }),
          ).rejects.toThrow("HTTPS");
          expect((await mirrorCtl.create(actor, mirrorProj, mirrorIn)).mirrors).toHaveLength(1);
          expect((await mirrorCtl.sync(actor, mirrorProj)).mirrors[0]?.lastAttempt).not.toBeNull();
          expect(
            (
              await mirrorCtl.remove(actor, mirrorProj, {
                commandID: uid(),
                remoteName: "remote_mirror_1",
                targetURL,
              })
            ).mirrors,
          ).toHaveLength(0);
        } finally {
          owned.restoreEnvironment();
        }
      },
      { endTimeout: 0 },
    ),
  60_000,
);
